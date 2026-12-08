const { chromium } = require('playwright');

const KNOWER_URL = 'https://knowerdocs.systra.info/chat/1096047a-3653-491a-b448-e8e2cf378b0a';
const PROFILE_DIR = './perfil-knower';

let context;
let page;
let starting;

async function startKnower() {
  if (page && !page.isClosed()) return page;
  if (starting) return starting;

  starting = (async () => {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'msedge',
      headless: false
    });

    page = context.pages()[0] || await context.newPage();
    await page.goto(KNOWER_URL);

    console.log('Knower aberto no Edge. Faça login, se necessário.');
    return page;
  })();

  try {
    return await starting;
  } finally {
    starting = null;
  }
}

async function askKnower(message) {
  const text = String(message || '').trim();

  if (!text) {
    throw new Error('A pergunta está vazia.');
  }

  const knowerPage = await startKnower();
  const caixa = knowerPage.getByRole('textbox').last();

  await caixa.waitFor({ state: 'visible', timeout: 15000 });
  await caixa.fill(text);
  await caixa.press('Enter');

  return { sent: true, message: text };
}

async function closeKnower() {
  if (context) {
    await context.close();
    context = null;
    page = null;
  }
}

module.exports = { startKnower, askKnower, closeKnower };

// Executar "node knower.js" abre o Knower para teste.
if (require.main === module) {
  startKnower().catch(erro => {
    console.error('Não foi possível abrir o Knower:', erro.message);
    process.exitCode = 1;
  });
}
