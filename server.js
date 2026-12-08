const express = require('express');
const path = require('node:path');
const {
  startKnower,
  askKnower,
  closeKnower
} = require('./knower');

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '32kb' }));

// Mostra o painel HTML.
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Recebe a pergunta enviada pelo painel e manda ao Knower.
app.post('/api/ask', async (req, res) => {
  const message = String(req.body?.message || '').trim();

  if (!message) {
    return res.status(400).json({ error: 'Escreva uma pergunta.' });
  }

  try {
    await askKnower(message);

    res.json({
      answer: 'Pergunta enviada ao Knower. A leitura da resposta ainda será adicionada.'
    });
  } catch (error) {
    console.error('Erro ao enviar pergunta:', error);
    res.status(500).json({
      error: 'Não consegui enviar a pergunta ao Knower. Confira se o Edge está aberto e conectado.'
    });
  }
});

async function main() {
  try {
    // Abre o Edge e o Knower ao iniciar o servidor.
    await startKnower();

    const server = app.listen(PORT, '127.0.0.1', () => {
      console.log(`Painel disponível em http://localhost:${PORT}`);
      console.log('Para encerrar, pressione Ctrl+C.');
    });

    async function shutdown() {
      server.close(async () => {
        await closeKnower();
        process.exit(0);
      });
    }

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    console.error('Não foi possível iniciar:', error.message);
    await closeKnower();
    process.exit(1);
  }
}

main();
