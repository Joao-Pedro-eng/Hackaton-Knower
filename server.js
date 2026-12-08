const express = require('express');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config.local.json');

const {
  openNewConversation,
  attachFiles,
  askKnower,
  closeKnower
} = require('./knower');

if (!config.projects || !Object.keys(config.projects).length) {
  throw new Error(
    'Adicione ao config.local.json ao menos uma obra e sua pasta local.'
  );
}

if (!config.knowerUrl) {
  throw new Error(
    'Adicione ao config.local.json o endereço do Knower em "knowerUrl".'
  );
}

const app = express();
const PORT = 3000;

// Guarda temporariamente os resultados da busca por palavra-chave.
const scans = new Map();
let activeSession = false;

app.use(express.json({ limit: '32kb' }));

function isPermissionError(error) {
  return error && (error.code === 'EACCES' || error.code === 'EPERM');
}

/**
 * Procura pastas cujo nome contenha a palavra-chave.
 * Só retorna pastas que tenham PDFs ou IFCs nelas ou nas subpastas.
 */
async function searchFoldersByKeyword(root, keyword) {
  const matches = [];
  const resolvedRoot = path.resolve(root);
  const normalizedKeyword = keyword.trim().toLocaleLowerCase();

  async function visit(directory) {
    let entries;

    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isPermissionError(error)) {
        return false;
      }

      throw error;
    }

    let containsDocuments = false;

    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const childContainsDocuments = await visit(fullPath);

        if (childContainsDocuments) {
          containsDocuments = true;
        }

        continue;
      }

      if (!entry.isFile()) continue;

      const extension = path.extname(entry.name).toLowerCase();

      if (extension === '.pdf' || extension === '.ifc') {
        containsDocuments = true;
      }
    }

    const isRoot = path.resolve(directory) === resolvedRoot;
    const folderName = path.basename(directory).toLocaleLowerCase();

    if (
      !isRoot &&
      containsDocuments &&
      folderName.includes(normalizedKeyword)
    ) {
      matches.push({
        directory,
        relativePath: path.relative(resolvedRoot, directory)
      });
    }

    return containsDocuments;
  }

  await visit(resolvedRoot);
  matches.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return matches;
}

/**
 * Reúne PDFs e IFCs da pasta selecionada e de suas subpastas.
 * Os nomes dos arquivos não são mostrados na lista de opções do painel.
 */
async function collectDocuments(directory, result = []) {
  let entries;

  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isPermissionError(error)) {
      return result;
    }

    throw error;
  }

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await collectDocuments(fullPath, result);
      continue;
    }

    if (!entry.isFile()) continue;

    const extension = path.extname(entry.name).toLowerCase();

    if (extension === '.pdf' || extension === '.ifc') {
      result.push(fullPath);
    }
  }

  return result;
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/projects', (req, res) => {
  res.json({
    projects: Object.keys(config.projects)
  });
});

// Busca pastas pelo nome e retorna somente os caminhos correspondentes.
app.post('/api/search-folders', async (req, res) => {
  try {
    const project = String(req.body?.project || '');
    const keyword = String(req.body?.keyword || '').trim();

    if (!config.projects[project]) {
      return res.status(400).json({
        error: 'Escolha uma obra válida.'
      });
    }

    if (keyword.length < 2) {
      return res.status(400).json({
        error: 'Digite pelo menos duas letras da pasta.'
      });
    }

    const root = path.resolve(config.projects[project]);

    if (!fsSync.existsSync(root)) {
      return res.status(400).json({
        error: 'Não encontrei a pasta-raiz local do ACC. Confira o config.local.json.'
      });
    }

    const rootStat = await fs.stat(root);

    if (!rootStat.isDirectory()) {
      return res.status(400).json({
        error: 'O caminho configurado para a obra não é uma pasta.'
      });
    }

    const foundFolders = await searchFoldersByKeyword(root, keyword);
    const scanId = crypto.randomUUID();
    const storedFolders = new Map();

    const folders = foundFolders.map(folder => {
      const folderId = crypto.randomUUID();

      storedFolders.set(folderId, folder);

      return {
        id: folderId,
        relativePath: folder.relativePath
      };
    });

    scans.set(scanId, storedFolders);

    res.json({
      scanId,
      folders
    });
  } catch (error) {
    console.error('Erro ao procurar pastas:', error);

    res.status(500).json({
      error: `Falha ao ler a pasta local do ACC: ${error.message}`
    });
  }
});

// Abre uma conversa e anexa os PDFs e IFCs da pasta selecionada.
app.post('/api/start-session', async (req, res) => {
  activeSession = false;

  let sessionFolder = null;

  try {
    const scanId = String(req.body?.scanId || '');
    const folderId = String(req.body?.folderId || '');

    const foldersForScan = scans.get(scanId);
    const selectedFolder = foldersForScan?.get(folderId);

    if (!selectedFolder) {
      return res.status(400).json({
        error: 'A seleção expirou. Pesquise a palavra-chave novamente.'
      });
    }

    const sourceFiles = await collectDocuments(selectedFolder.directory);

    if (!sourceFiles.length) {
      return res.status(400).json({
        error: 'Não encontrei PDFs ou IFCs nessa pasta ou em suas subpastas.'
      });
    }

    const sessionId = crypto.randomUUID();

    sessionFolder = path.join(
      __dirname,
      'runtime',
      'sessions',
      sessionId
    );

    await fs.mkdir(sessionFolder, { recursive: true });

    const filesToAttach = [];

    for (const sourcePath of sourceFiles) {
      const extension = path.extname(sourcePath).toLowerCase();

      if (extension === '.pdf') {
        // O PDF é anexado como original.
        filesToAttach.push(sourcePath);
        continue;
      }

      if (extension === '.ifc') {
        // Mantém a estrutura das subpastas e troca o sufixo para .txt.
        const relativePath = path
          .relative(selectedFolder.directory, sourcePath)
          .replace(/\.ifc$/i, '.txt');

        const textPath = path.resolve(sessionFolder, relativePath);

        await fs.mkdir(path.dirname(textPath), { recursive: true });

        try {
          // Cria outro nome para o mesmo conteúdo, sem copiá-lo no disco.
          await fs.link(sourcePath, textPath);
        } catch (linkError) {
          const hardLinkUnavailable = [
            'EXDEV',
            'EPERM',
            'EACCES',
            'ENOTSUP'
          ].includes(linkError.code);

          if (!hardLinkUnavailable) {
            throw linkError;
          }

          // Se o sistema não permitir hard links, tenta uma cópia normal.
          try {
            await fs.copyFile(sourcePath, textPath);
          } catch (copyError) {
            if (copyError.code === 'ENOSPC') {
              throw new Error(
                'O disco está sem espaço para copiar o IFC como TXT. Libere espaço ou use uma pasta temporária em outro disco.'
              );
            }

            throw copyError;
          }
        }

        filesToAttach.push(textPath);
      }
    }

    if (!filesToAttach.length) {
      return res.status(400).json({
        error: 'Não encontrei arquivos compatíveis para anexar.'
      });
    }

    // Esta chamada abre o Edge e navega para o URL do Knower configurado.
    await openNewConversation();

    // Anexa os arquivos no Knower pelo botão do clipe.
    await attachFiles(filesToAttach);

    scans.delete(scanId);
    activeSession = true;

    res.json({
      attachedCount: filesToAttach.length,
      folder: selectedFolder.relativePath
    });
  } catch (error) {
    console.error('Erro ao preparar a sessão:', error);

    // Remove temporários parciais. Os arquivos originais do ACC não são removidos.
    if (sessionFolder) {
      try {
        await fs.rm(sessionFolder, { recursive: true, force: true });
      } catch (cleanupError) {
        console.error('Não consegui limpar os temporários:', cleanupError);
      }
    }

    res.status(500).json({
      error: `Não consegui abrir a conversa ou anexar os documentos: ${error.message}`
    });
  }
});

// Envia uma pergunta para a conversa atual do Knower.
app.post('/api/ask', async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();

    if (!activeSession) {
      return res.status(400).json({
        error: 'Primeiro prepare uma sessão e anexe os documentos.'
      });
    }

    if (!message) {
      return res.status(400).json({
        error: 'Escreva uma pergunta.'
      });
    }

    const answer = await askKnower(message);

    res.json({ answer });
  } catch (error) {
    console.error('Erro ao perguntar ao Knower:', error);

    res.status(500).json({
      error: error.message
    });
  }
});

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`Painel disponível em http://localhost:${PORT}`);
  console.log('Mantenha este terminal aberto enquanto usar o painel.');
});

async function shutdown() {
  server.close(async () => {
    try {
      await closeKnower();
    } catch (error) {
      console.error('Erro ao fechar o Edge:', error);
    }

    process.exit(0);
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);