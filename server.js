const express = require('express');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const config = require('./config.local.json');

const execFileAsync = promisify(execFile);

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
const scans = new Map();

const pythonScript = path.join(__dirname, 'ifc_extractor.py');
const categoriesFile = path.join(__dirname, 'categories.json');

let activeSession = null;

app.use(express.json({ limit: '32kb' }));

function getPythonCommand() {
  if (config.pythonCommand) {
    return {
      command: config.pythonCommand,
      prefixArgs: []
    };
  }

  if (process.platform === 'win32') {
    return {
      command: 'py',
      prefixArgs: ['-3']
    };
  }

  return {
    command: 'python3',
    prefixArgs: []
  };
}

async function runIfcExtractor(args) {
  const { command, prefixArgs } = getPythonCommand();

  const result = await execFileAsync(
    command,
    [...prefixArgs, pythonScript, ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  return String(result.stdout || '').trim();
}

function isPermissionError(error) {
  return error && (error.code === 'EACCES' || error.code === 'EPERM');
}

async function cleanupActiveSession() {
  if (activeSession?.sessionFolder) {
    await fs.rm(activeSession.sessionFolder, {
      recursive: true,
      force: true
    }).catch(error => {
      console.error('Não consegui limpar a sessão anterior:', error);
    });
  }

  activeSession = null;
}

async function searchFoldersByKeyword(root, keyword) {
  const matches = [];
  const resolvedRoot = path.resolve(root);
  const normalizedKeyword = keyword.trim().toLocaleLowerCase();

  async function visit(directory) {
    let entries;

    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isPermissionError(error)) return false;
      throw error;
    }

    let containsDocuments = false;

    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (await visit(fullPath)) containsDocuments = true;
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

async function collectDocuments(directory, result = []) {
  let entries;

  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isPermissionError(error)) return result;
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
  res.json({ projects: Object.keys(config.projects) });
});

app.post('/api/search-folders', async (req, res) => {
  try {
    const project = String(req.body?.project || '');
    const keyword = String(req.body?.keyword || '').trim();

    if (!config.projects[project]) {
      return res.status(400).json({ error: 'Escolha uma obra válida.' });
    }

    if (keyword.length < 2) {
      return res.status(400).json({
        error: 'Digite pelo menos duas letras da pasta.'
      });
    }

    const root = path.resolve(config.projects[project]);

    if (!fsSync.existsSync(root)) {
      return res.status(400).json({
        error:
          'Não encontrei a pasta-raiz local do ACC. Confira o config.local.json.'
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
    res.json({ scanId, folders });
  } catch (error) {
    console.error('Erro ao procurar pastas:', error);

    res.status(500).json({
      error: `Falha ao ler a pasta local do ACC: ${error.message}`
    });
  }
});

app.post('/api/start-session', async (req, res) => {
  await cleanupActiveSession();

  let sessionFolder = null;
  let scanId = '';

  try {
    scanId = String(req.body?.scanId || '');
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

    const indexFolder = path.join(sessionFolder, 'ifc-indexes');
    await fs.mkdir(indexFolder, { recursive: true });

    const pdfFiles = [];
    const ifcIndexes = [];
    const preparationFailures = [];

    let ifcNumber = 0;

    for (const sourcePath of sourceFiles) {
      const extension = path.extname(sourcePath).toLowerCase();

      if (extension === '.pdf') {
        pdfFiles.push(sourcePath);
        continue;
      }

      if (extension !== '.ifc') continue;

      ifcNumber += 1;

      const indexPath = path.join(
        indexFolder,
        `${String(ifcNumber).padStart(3, '0')}_${path.basename(sourcePath)}.json`
      );

      try {
        await runIfcExtractor([
          'build',
          '--ifc',
          sourcePath,
          '--output',
          indexPath
        ]);

        ifcIndexes.push({
          sourceName: path.basename(sourcePath),
          indexPath
        });

        console.log(`[Server] IFC indexado: ${path.basename(sourcePath)}`);
      } catch (error) {
        preparationFailures.push({
          name: path.basename(sourcePath),
          reason:
            `Não foi possível ler/indexar o IFC: ` +
            String(error.message || error).slice(0, 1000)
        });

        console.error(`[Server] Falha ao indexar ${sourcePath}:`, error);
      }
    }

    if (!pdfFiles.length && !ifcIndexes.length) {
      scans.delete(scanId);

      await fs.rm(sessionFolder, {
        recursive: true,
        force: true
      }).catch(() => {});

      sessionFolder = null;

      return res.json({
        sessionReady: false,
        attachedCount: 0,
        parsedIfcCount: 0,
        failedFiles: preparationFailures,
        folder: selectedFolder.relativePath
      });
    }

    await openNewConversation();

    const uploadResult = pdfFiles.length
      ? await attachFiles(pdfFiles)
      : { attachedFiles: [], failedFiles: [] };

    const failedFiles = [
      ...preparationFailures,
      ...(uploadResult.failedFiles || [])
    ];

    const attachedCount = (uploadResult.attachedFiles || []).length;
    const sessionReady = attachedCount > 0 || ifcIndexes.length > 0;

    scans.delete(scanId);

    activeSession = sessionReady
      ? {
          sessionFolder,
          ifcIndexes,
          folder: selectedFolder.relativePath
        }
      : null;

    if (!sessionReady && sessionFolder) {
      await fs.rm(sessionFolder, {
        recursive: true,
        force: true
      }).catch(() => {});

      sessionFolder = null;
    } else {
      // Mantém os índices até a próxima sessão.
      sessionFolder = null;
    }

    res.json({
      sessionReady,
      attachedCount,
      parsedIfcCount: ifcIndexes.length,
      failedFiles,
      folder: selectedFolder.relativePath
    });
  } catch (error) {
    console.error('Erro ao preparar a sessão:', error);

    if (scanId) scans.delete(scanId);

    if (sessionFolder) {
      await fs.rm(sessionFolder, {
        recursive: true,
        force: true
      }).catch(cleanupError => {
        console.error('Não consegui limpar os temporários:', cleanupError);
      });
    }

    activeSession = null;

    res.status(500).json({
      error: `Não consegui preparar a sessão: ${error.message}`
    });
  }
});

app.post('/api/ask', async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();

    if (!activeSession) {
      return res.status(400).json({
        error: 'Primeiro prepare uma sessão e disponibilize os documentos.'
      });
    }

    if (!message) {
      return res.status(400).json({ error: 'Escreva uma pergunta.' });
    }

    let questionForKnower = message;

    if (activeSession.ifcIndexes.length) {
      const reports = [];

      for (const ifcIndex of activeSession.ifcIndexes) {
        const report = await runIfcExtractor([
          'query',
          '--index',
          ifcIndex.indexPath,
          '--categories',
          categoriesFile,
          '--question',
          message
        ]);

        reports.push(
          `Arquivo IFC: ${ifcIndex.sourceName}\n${report}`
        );
      }

      questionForKnower = [
        'Contexto estruturado extraído localmente dos modelos IFC.',
        ...reports,
        'Use os GlobalIds, nomes, tipos, fabricantes, modelos, pavimentos e propriedades como evidência. ' +
          'As correspondências são pré-seleções textuais: não trate automaticamente candidatos como uma contagem definitiva. ' +
          'Não confunda definições de tipo com instâncias físicas.',
        `Pergunta original do usuário: ${message}`
      ].join('\n\n');
    }

    const answer = await askKnower(questionForKnower);
    res.json({ answer });
  } catch (error) {
    console.error('Erro ao perguntar ao Knower:', error);
    res.status(500).json({ error: error.message });
  }
});

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`Painel disponível em http://localhost:${PORT}`);
  console.log('Mantenha este terminal aberto enquanto usar o painel.');
});

async function shutdown() {
  server.close(async () => {
    try {
      await cleanupActiveSession();
      await closeKnower();
    } catch (error) {
      console.error('Erro ao encerrar a sessão:', error);
    }

    process.exit(0);
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);