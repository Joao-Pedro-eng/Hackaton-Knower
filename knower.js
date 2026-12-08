const { chromium } = require('playwright');
const path = require('node:path');
const config = require('./config.local.json');

let context;
let page;
let starting;
let requestQueue = Promise.resolve();

async function getPage() {
  if (page && !page.isClosed()) return page;
  if (starting) return starting;

  starting = (async () => {
    console.log('[Knower] Abrindo o Microsoft Edge...');

    context = await chromium.launchPersistentContext(
      path.join(__dirname, 'perfil-knower'),
      {
        channel: 'msedge',
        headless: false
      }
    );

    page = context.pages()[0] || await context.newPage();
    console.log('[Knower] Edge aberto.');

    return page;
  })();

  try {
    return await starting;
  } finally {
    starting = null;
  }
}

async function openNewConversation() {
  const knowerPage = await getPage();

  if (!config.knowerUrl) {
    throw new Error(
      'O endereço do Knower não está preenchido em config.local.json.'
    );
  }

  console.log('[Knower] Abrindo a conversa...');
  await knowerPage.goto(config.knowerUrl);
  await knowerPage.waitForLoadState('domcontentloaded').catch(() => {});

  await knowerPage
    .locator('button:has(svg.lucide-paperclip-icon)')
    .waitFor({ state: 'visible', timeout: 120000 });

  console.log('[Knower] Conversa pronta.');
  return knowerPage;
}

async function attachFiles(filePaths) {
  const knowerPage = await getPage();

  if (!filePaths.length) {
    return { attachedFiles: [], failedFiles: [] };
  }

  const clipButton = knowerPage
    .locator('button:has(svg.lucide-paperclip-icon)')
    .first();

  await clipButton.waitFor({ state: 'visible', timeout: 120000 });
  await clipButton.click();

  await knowerPage
    .getByText('My Documents', { exact: false })
    .waitFor({ state: 'visible', timeout: 30000 });

  const attachedFiles = [];
  const failedFiles = [];

  for (const filePath of filePaths) {
    const fileName = path.basename(filePath);

    try {
      const addFilesButton = knowerPage
        .locator('button:has(svg.lucide-file-up-icon)')
        .filter({ hasText: /Add new files/i })
        .first();

      await addFilesButton.waitFor({
        state: 'visible',
        timeout: 30000
      });

      const chooserPromise = knowerPage.waitForEvent('filechooser', {
        timeout: 30000
      });

      await addFilesButton.click();

      const chooser = await chooserPromise;
      await chooser.setFiles(filePath);

      // O Knower marca automaticamente o arquivo.
      // Não verificamos a caixa nem o nome visível.
      await knowerPage.waitForTimeout(800);

      attachedFiles.push(fileName);
      console.log(`[Knower] Arquivo disponibilizado: ${fileName}`);
    } catch (error) {
      failedFiles.push({
        name: fileName,
        reason: error.message || 'Falha ao disponibilizar o arquivo.'
      });

      console.error(`[Knower] Pulando ${fileName}:`, error);
    }
  }

  if (attachedFiles.length > 0) {
    const confirmButton = knowerPage.getByRole('button', {
      name: 'Confirm',
      exact: true
    });

    await confirmButton.waitFor({
      state: 'visible',
      timeout: 30000
    });

    console.log('[Knower] Aguardando 5 segundos antes de confirmar...');
    await knowerPage.waitForTimeout(5000);

    await confirmButton.click({ timeout: 30000 });
    await knowerPage.waitForTimeout(800);
  } else {
    await knowerPage.keyboard.press('Escape').catch(() => {});
  }

  return {
    attachedFiles,
    failedFiles
  };
}

function normalizeWithMap(text) {
  let normalized = '';
  const originalIndexes = [];

  for (let index = 0; index < text.length; index++) {
    const character = text[index];

    if (/\s/.test(character)) {
      if (normalized.length && normalized[normalized.length - 1] !== ' ') {
        normalized += ' ';
        originalIndexes.push(index);
      }
      continue;
    }

    normalized += character;
    originalIndexes.push(index);
  }

  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    originalIndexes.pop();
  }

  return { normalized, originalIndexes };
}

function countOccurrences(text, searchText) {
  if (!searchText) return 0;

  let count = 0;
  let position = 0;

  while (true) {
    position = text.indexOf(searchText, position);
    if (position === -1) break;

    count++;
    position += searchText.length;
  }

  return count;
}

function extractTextAfterAnchor(pageText, anchor) {
  const page = normalizeWithMap(pageText);
  const normalizedAnchor = String(anchor || '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalizedAnchor) return null;

  const position = page.normalized.lastIndexOf(normalizedAnchor);
  if (position === -1) return null;

  const lastAnchorCharacter =
    position + normalizedAnchor.length - 1;

  const originalEnd = page.originalIndexes[lastAnchorCharacter];
  if (originalEnd === undefined) return null;

  return pageText.slice(originalEnd + 1).trim();
}

function cleanAnswer(text) {
  let lines = String(text || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  const ignoredLines = new Set([
    'message',
    'mensagem',
    'stop generating',
    'regenerate',
    'copy',
    'copiar'
  ]);

  lines = lines.filter(line => !ignoredLines.has(line.toLowerCase()));

  const sourceHeading = lines.findIndex(line =>
    /^(sources?|references?|fontes|refer[eê]ncias|linked files|attached files|arquivos vinculados|documentos vinculados)\s*:?\s*$/i.test(line)
  );

  if (sourceHeading > 0) {
    lines = lines.slice(0, sourceHeading);
  }

  return lines.join('\n').trim();
}

async function sendQuestion(message) {
  const knowerPage = await getPage();
  const textBox = knowerPage.getByRole('textbox').last();
  const body = knowerPage.locator('body');

  await textBox.waitFor({ state: 'visible', timeout: 30000 });

  const normalizedMessage = String(message)
    .replace(/\s+/g, ' ')
    .trim();

  const beforeText = await body.innerText();
  const beforeNormalized = normalizeWithMap(beforeText).normalized;
  const beforeOccurrences = countOccurrences(
    beforeNormalized,
    normalizedMessage
  );

  await textBox.fill(message);
  await textBox.press('Enter');

  const deadline = Date.now() + 180000;
  let previousAnswer = '';
  let stableSince = 0;

  while (Date.now() < deadline) {
    const pageText = await body.innerText();
    const currentNormalized = normalizeWithMap(pageText).normalized;
    const currentOccurrences = countOccurrences(
      currentNormalized,
      normalizedMessage
    );

    if (currentOccurrences > beforeOccurrences) {
      const rawTail = extractTextAfterAnchor(pageText, message);
      const answer = cleanAnswer(rawTail);

      if (answer && answer === previousAnswer) {
        if (Date.now() - stableSince >= 2500) {
          return answer;
        }
      } else if (answer) {
        previousAnswer = answer;
        stableSince = Date.now();
      } else {
        previousAnswer = '';
        stableSince = 0;
      }
    }

    await knowerPage.waitForTimeout(500);
  }

  throw new Error(
    'Não consegui localizar uma resposta estável do Knower em 180 segundos. Confira a conversa aberta no Edge.'
  );
}

function askKnower(message) {
  const text = String(message || '').trim();

  if (!text) {
    return Promise.reject(new Error('A pergunta está vazia.'));
  }

  const task = requestQueue.then(() => sendQuestion(text));
  requestQueue = task.catch(() => {});

  return task;
}

async function closeKnower() {
  if (context) {
    await context.close();
    context = null;
    page = null;
  }
}

module.exports = {
  openNewConversation,
  attachFiles,
  askKnower,
  closeKnower
};