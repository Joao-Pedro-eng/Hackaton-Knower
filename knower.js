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

/**
 * Lê o bloco da última resposta da IA e remove o prompt da automação caso ele venha junto no contêiner pai.
 */
async function extractLatestAssistantResponse(knowerPage, sentMessage) {
  const rawBlock = await knowerPage.evaluate(() => {
    const copyIcons = Array.from(
      document.querySelectorAll('svg.lucide-copy, svg.lucide-copy-icon, svg[class*="copy"]')
    );

    if (copyIcons.length > 0) {
      const lastIcon = copyIcons[copyIcons.length - 1];
      let container = lastIcon.closest('button')?.parentElement;

      for (let i = 0; i < 6 && container; i++) {
        const parent = container.parentElement;
        if (!parent) break;

        const text = (parent.innerText || '').trim();
        if (text.includes('Ask anything') || parent.tagName === 'MAIN') {
          break;
        }
        container = parent;
      }

      if (container) {
        const clone = container.cloneNode(true);
        clone.querySelectorAll('button, svg').forEach(el => el.remove());
        return (clone.innerText || '').trim();
      }
    }

    return '';
  });

  if (!rawBlock) return '';

  // 1. Se o contêiner trouxe o prompt do IFC, corta tudo até o fim da linha "Pergunta original do usuário: ..."
  const userQuestionMatch = rawBlock.match(/Pergunta original do usu[áa]rio:\s*[^\r\n]+/i);
  if (userQuestionMatch) {
    const cutIndex = userQuestionMatch.index + userQuestionMatch[0].length;
    return rawBlock.slice(cutIndex).trim();
  }

  // 2. Caso não tenha IFC (apenas PDFs), remove a própria mensagem enviada caso ela apareça no topo do bloco
  const cleanSent = String(sentMessage || '').trim();
  if (cleanSent && rawBlock.startsWith(cleanSent)) {
    return rawBlock.slice(cleanSent.length).trim();
  }

  return rawBlock.trim();
}

async function sendQuestion(message) {
  const knowerPage = await getPage();
  const textBox = knowerPage.getByRole('textbox').last();
  const trimmedMessage = String(message).trim();

  await textBox.waitFor({ state: 'visible', timeout: 30000 });

  const beforeCopyCount = await knowerPage
    .locator('svg.lucide-copy, svg.lucide-copy-icon, svg[class*="copy"]')
    .count();

  const beforeLastAnswer = await extractLatestAssistantResponse(knowerPage, trimmedMessage);

  console.log('[Knower] Enviando pergunta...');
  await textBox.click();
  await textBox.fill(trimmedMessage);
  await knowerPage.waitForTimeout(300);
  await textBox.press('Enter');
  await knowerPage.waitForTimeout(500);

  const remainingInput = await textBox.inputValue().catch(() => '');
  if (remainingInput.trim().length > 0) {
    const sendBtn = knowerPage
      .locator('button:has(svg.lucide-arrow-up), button:has(svg.lucide-arrow-up-icon), button:has(svg.lucide-send)')
      .last();
    if (await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click().catch(() => {});
    }
  }

  console.log('[Knower] Aguardando resposta da IA...');

  const deadline = Date.now() + 180000;
  let previousAnswer = '';
  let stableSince = 0;

  while (Date.now() < deadline) {
    const currentCopyCount = await knowerPage
      .locator('svg.lucide-copy, svg.lucide-copy-icon, svg[class*="copy"]')
      .count();

    const currentAnswer = await extractLatestAssistantResponse(knowerPage, trimmedMessage);

    const hasNewResponseBlock =
      currentCopyCount > beforeCopyCount ||
      (currentAnswer && currentAnswer !== beforeLastAnswer);

    if (hasNewResponseBlock && currentAnswer) {
      if (currentAnswer === previousAnswer) {
        if (Date.now() - stableSince >= 1500) {
          console.log('[Knower] Resposta capturada com sucesso!');
          return currentAnswer;
        }
      } else {
        previousAnswer = currentAnswer;
        stableSince = Date.now();
      }
    }

    await knowerPage.waitForTimeout(500);
  }

  throw new Error(
    'Não consegui capturar a resposta do Knower em 180 segundos. Confira a conversa aberta no Edge.'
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