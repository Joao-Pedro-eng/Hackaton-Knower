const { chromium } = require('playwright');

const KNOWER_URL = 'COLE_AQUI_A_URL_REAL_DO_KNOWER';
const PROFILE_DIR = './perfil-knower';

let context;
let page;
let starting;
let requestQueue = Promise.resolve();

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

async function sendQuestion(message) {
  const knowerPage = await startKnower();
  const textBox = knowerPage.getByRole('textbox').last();

  await textBox.waitFor({ state: 'visible', timeout: 15000 });
  await textBox.fill(message);
  await textBox.press('Enter');

  const body = knowerPage.locator('body');
  const deadline = Date.now() + 90000;
  let previousTail = '';
  let stableSince = 0;

  while (Date.now() < deadline) {
    const pageText = await body.innerText();
    const questionPosition = pageText.lastIndexOf(message);

    if (questionPosition !== -1) {
      const answerText = pageText
        .slice(questionPosition + message.length)
        .trim();

      if (answerText && answerText === previousTail) {
        if (Date.now() - stableSince >= 2500) {
          return { message, answer: answerText };
        }
      } else if (answerText) {
        previousTail = answerText;
        stableSince = Date.now();
      }
    }

    await knowerPage.waitForTimeout(500);
  }

  throw new Error(
    'Não consegui detectar a resposta do Knower em 90 segundos.'
  );
}

function askKnower(message) {
  const text = String(message || '').trim();

  if (!text) {
    return Promise.reject(new Error('A pergunta está vazia.'));
  }

  // Evita enviar duas perguntas ao mesmo tempo.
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

module.exports = { startKnower, askKnower, closeKnower };

if (require.main === module) {
  startKnower().catch(error => {
    console.error('Não foi possível abrir o Knower:', error.message);
    process.exitCode = 1;
  });
}
