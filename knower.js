const { chromium } = require('playwright');
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');

(async () => {
  const terminal = readline.createInterface({ input, output });
  let context;

  try {
    context = await chromium.launchPersistentContext('./perfil-knower', {
      channel: 'msedge',
      headless: false
    });

    const page = context.pages()[0] || await context.newPage();

    // Troque pela mesma URL do Knower que você já usou.
    await page.goto('COLE_AQUI_A_URL_DO_KNOWER');

    await terminal.question(
      'Se precisar, faça login no Edge. Quando o chat estiver pronto, volte aqui e pressione Enter...'
    );

    // Usa a última caixa de texto encontrada na página.
    const caixa = page.getByRole('textbox').last();
    await caixa.waitFor({ state: 'visible', timeout: 15000 });
    await caixa.fill('Como está o clima hoje?');
    await caixa.press('Enter');

    await terminal.question(
      'Pergunta enviada. Veja a resposta no Edge; pressione Enter aqui para fechar...'
    );

    await context.close();
  } catch (erro) {
    console.error('Ocorreu um erro:', erro.message);
    if (context) await context.close();
  } finally {
    terminal.close();
  }
})();
