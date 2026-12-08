const { chromium } = require('playwright');
const path = require('node:path');
const config = require('./config.local.json');

let context;
let page;
let starting;
let requestQueue = Promise.resolve();

async function getPage() {
  if (page && !page.isClosed()) {
    return page;
  }

  if (starting) {
    return starting;
  }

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

  console.log('[Knower] Navegando para o endereço configurado...');
  await knowerPage.goto(config.knowerUrl);
  await knowerPage.waitForLoadState('domcontentloaded').catch(() => {});

  console.log('[Knower] Aguardando o botão de anexar arquivos...');

  await knowerPage
    .locator('button:has(svg.lucide-paperclip-icon)')
    .waitFor({ state: 'visible', timeout: 120000 });

  console.log('[Knower] Conversa pronta para receber documentos.');
  return knowerPage;
}

async function attachFiles(filePaths) {
  const knowerPage = await getPage();
  const clipButton = knowerPage
    .locator('button:has(svg.lucide-paperclip-icon)')
    .first();

  await clipButton.waitFor({ state: 'visible', timeout: 120000 });

  for (const filePath of filePaths) {
    console.log(`[Knower] Anexando: ${path.basename(filePath)}`);

    const chooserPromise = knowerPage.waitForEvent('filechooser', {
      timeout: 15000
    });

    await clipButton.click();

    const chooser = await chooserPromise;
    await chooser.setFiles(filePath);

    await knowerPage
      .getByText(path.basename(filePath), { exact: false })
      .last()
      .waitFor({ state: 'visible', timeout: 120000 });
  }

  console.log('[Knower] Anexos adicionados.');
}

async function sendQuestion(message) {
  const knowerPage = await getPage();
  const textBox = knowerPage.getByRole('textbox').last();

  await textBox.waitFor({ state: 'visible', timeout: 30000 });
  await textBox.fill(message);
  await textBox.press('Enter');

  const body = knowerPage.locator('body');
  const deadline = Date.now() + 90000;

  let previousAnswer = '';
  let stableSince = 0;

  while (Date.now() < deadline) {
    const pageText = await body.innerText();
    const questionPosition = pageText.lastIndexOf(message);

    if (questionPosition !== -1) {
      const rawTail = pageText
        .slice(questionPosition + message.length)
        .trim();

      const answer = rawTail
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line =>
          line &&
          line.toLowerCase() !== 'message' &&
          line.toLowerCase() !== 'mensagem'
        )
        .join('\n');

      if (answer && answer === previousAnswer) {
        if (Date.now() - stableSince >= 2500) {
          return answer;
        }
      } else if (answer) {
        previousAnswer = answer;
        stableSince = Date.now();
      }
    }

    await knowerPage.waitForTimeout(500);
  }

  throw new Error('Não consegui detectar a resposta do Knower em 90 segundos.');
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