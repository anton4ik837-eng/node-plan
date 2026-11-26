const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');

// Данные лежат рядом с приложением, чтобы их было легко найти и скопировать.
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'board.json');

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 980,
    minHeight: 620,
    title: 'Node Plan — граф задач',
    backgroundColor: '#11141b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

function readTextFile(file) {
  return fs.promises.readFile(file, 'utf8');
}

async function writeTextFile(file, text) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.tmp';
  await fs.promises.writeFile(temp, text, 'utf8');
  await fs.promises.rename(temp, file);
}

ipcMain.handle('plan:load', async () => {
  try {
    if (!fs.existsSync(DATA_FILE)) return { ok: true, exists: false, text: null, file: DATA_FILE };
    return { ok: true, exists: true, text: await readTextFile(DATA_FILE), file: DATA_FILE };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), file: DATA_FILE };
  }
});

ipcMain.handle('plan:save', async (_event, text) => {
  try {
    await writeTextFile(DATA_FILE, text);
    return { ok: true, file: DATA_FILE };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
});

ipcMain.handle('plan:export', async (_event, text, suggestedName) => {
  try {
    const result = await dialog.showSaveDialog(win, {
      title: 'Экспорт плана в JSON',
      defaultPath: path.join(app.getPath('documents'), suggestedName || 'node-plan.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { ok: true, canceled: true };
    await writeTextFile(result.filePath, text);
    return { ok: true, canceled: false, file: result.filePath };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
});

ipcMain.handle('plan:import', async () => {
  try {
    const result = await dialog.showOpenDialog(win, {
      title: 'Импорт плана из JSON',
      properties: ['openFile'],
      filters: [
        { name: 'JSON', extensions: ['json'] },
        { name: 'Все файлы', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true };
    const file = result.filePaths[0];
    return { ok: true, canceled: false, text: await readTextFile(file), file };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
});

ipcMain.handle('plan:open-data-folder', async () => {
  await shell.openPath(DATA_DIR);
  return { ok: true, file: DATA_FILE };
});
