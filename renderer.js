'use strict';

const $ = (id) => document.getElementById(id);

const STATUS_LABELS = {
  todo: 'Запланировано',
  in_progress: 'В работе',
  done: 'Готово',
  blocked: 'Заблокировано',
};
const PRIORITY_LABELS = { high: 'Высокий', medium: 'Средний', low: 'Низкий' };
const EDGE_LABELS = { sequence: 'дальше', blocking: 'блокирует', related: 'связано' };

const README_TEXT = 'Формат node-plan v1. nodes — задачи с рекурсивно вложенными подзадачами (subtasks). edges — направленные связи from -> to с типами sequence | blocking | related. status: todo | in_progress | done | blocked. priority: high | medium | low. dueDate: YYYY-MM-DD. position — координаты карточки на холсте, viewport — смещение и масштаб. summary_markdown — человекочитаемая сводка плана, удобна для чтения нейросетями.';

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function isOverdue(node) {
  return !!(node.dueDate && node.dueDate < todayString() && node.status !== 'done');
}
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
function emptyState() {
  const now = new Date().toISOString();
  return {
    format: 'node-plan',
    version: 1,
    title: 'Мой план',
    createdAt: now,
    updatedAt: now,
    viewport: { x: 60, y: 70, zoom: 1 },
    orientation: 'vertical',
    nodes: [],
    edges: [],
  };
}

let state = emptyState();
const ui = {
  selectedNodeId: null,
  selectedNodeIds: new Set(),
  selectedEdgeId: null,
  clipboard: null,
  pasteCount: 0,
  search: '',
  status: 'all',
  priority: 'all',
  overdue: false,
  drag: null,
  pan: null,
  connecting: null,
  connectTarget: null,
  marquee: null,
  saveTimer: null,
};

let history = [];
let historyIndex = -1;
let historyPending = false;
let fieldSnapshot = null;
let edgeFrame = 0;
let freshSeed = false;
let tagSuggestItems = [];
let tagSuggestIndex = 0;
let tagSuggestInput = null;

// Кэши DOM и размеров, чтобы не вызывать forced layout на каждый кадр.
let nodeIndex = new Map();
let nodeElements = new Map();
let nodeMetrics = new Map();
let edgeElements = new Map();
let tempEdgeElement = null;
let canvasRectCache = null;

/* ---------- данные и нормализация ---------- */

function normalizeSubtask(raw, depth = 0) {
  if (!raw || typeof raw !== 'object' || depth > 12) return null;
  return {
    id: String(raw.id || uid('s')),
    title: String(raw.title || 'Без названия'),
    done: !!raw.done,
    subtasks: Array.isArray(raw.subtasks)
      ? raw.subtasks.map((item) => normalizeSubtask(item, depth + 1)).filter(Boolean)
      : [],
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes)) {
    throw new Error('В файле нет массива nodes — это не план Node Plan');
  }
  const usedIds = new Set();
  const nodes = raw.nodes.map((item, index) => {
    if (!item || typeof item !== 'object') return null;
    let id = String(item.id || uid('n'));
    if (usedIds.has(id)) id = uid('n');
    usedIds.add(id);
    const pos = item.position && typeof item.position === 'object' ? item.position : {};
    const x = Number.isFinite(Number(pos.x)) ? Number(pos.x) : 60 + (index % 4) * 300;
    const y = Number.isFinite(Number(pos.y)) ? Number(pos.y) : 60 + Math.floor(index / 4) * 260;
    return {
      id,
      title: String(item.title || `Задача ${index + 1}`),
      description: String(item.description || ''),
      status: STATUS_LABELS[item.status] ? item.status : 'todo',
      priority: PRIORITY_LABELS[item.priority] ? item.priority : 'medium',
      dueDate: typeof item.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate) ? item.dueDate : null,
      tags: Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean) : [],
      notes: String(item.notes || ''),
      position: { x, y },
      subtasks: Array.isArray(item.subtasks)
        ? item.subtasks.map((sub) => normalizeSubtask(sub)).filter(Boolean)
        : [],
    };
  }).filter(Boolean);

  const nodeIds = new Set(nodes.map((node) => node.id));
  const pairs = new Set();
  const edges = (Array.isArray(raw.edges) ? raw.edges : []).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const from = String(item.from || '');
    const to = String(item.to || '');
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return null;
    const key = `${from}>${to}`;
    if (pairs.has(key)) return null;
    pairs.add(key);
    return {
      id: String(item.id || uid('e')),
      from,
      to,
      type: EDGE_LABELS[item.type] ? item.type : 'sequence',
      label: String(item.label || ''),
    };
  }).filter(Boolean);

  const view = raw.viewport && typeof raw.viewport === 'object' ? raw.viewport : {};
  return {
    format: 'node-plan',
    version: 1,
    title: String(raw.title || 'Мой план'),
    createdAt: String(raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
    viewport: {
      x: Number.isFinite(Number(view.x)) ? Number(view.x) : 60,
      y: Number.isFinite(Number(view.y)) ? Number(view.y) : 70,
      zoom: clamp(Number(view.zoom) || 1, 0.25, 2.5),
    },
    orientation: raw.orientation === 'horizontal' ? 'horizontal' : 'vertical',
    nodes,
    edges,
  };
}

function subtaskLines(list, depth) {
  const indent = '  '.repeat(depth);
  const lines = [];
  list.forEach((item) => {
    lines.push(`${indent}- [${item.done ? 'x' : ' '}] ${item.title}`);
    if (item.subtasks.length) lines.push(...subtaskLines(item.subtasks, depth + 1));
  });
  return lines;
}

function buildSummary(source) {
  const lines = [
    `# ${source.title || 'План'}`,
    '',
    `Всего задач: ${source.nodes.length}. Завершено: ${source.nodes.filter((node) => node.status === 'done').length}.`,
    '',
  ];
  const titleById = new Map(source.nodes.map((node) => [node.id, node.title]));
  const outgoing = new Map();
  const incoming = new Map();
  source.edges.forEach((edge) => {
    const text = `→ ${titleById.get(edge.to) || edge.to} (${EDGE_LABELS[edge.type] || edge.type})`;
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from).push(text);
    const back = `← ${titleById.get(edge.from) || edge.from} (${EDGE_LABELS[edge.type] || edge.type})`;
    if (!incoming.has(edge.to)) incoming.set(edge.to, []);
    incoming.get(edge.to).push(back);
  });
  source.nodes.forEach((node, index) => {
    const stats = subtaskStats(node);
    lines.push(`## ${index + 1}. ${node.title}`);
    lines.push(`- Статус: ${STATUS_LABELS[node.status] || node.status}`);
    lines.push(`- Приоритет: ${PRIORITY_LABELS[node.priority] || node.priority}`);
    if (node.dueDate) lines.push(`- Срок: ${node.dueDate}${isOverdue(node) ? ' (просрочено)' : ''}`);
    if (node.description) lines.push(`- Описание: ${node.description.replace(/\s+/g, ' ').trim()}`);
    if (node.tags.length) lines.push(`- Метки: ${node.tags.join(', ')}`);
    lines.push(`- Прогресс: ${stats.done}/${stats.total} подзадач`);
    if (stats.total) {
      lines.push('- Подзадачи:');
      lines.push(...subtaskLines(node.subtasks, 1));
    }
    if (node.notes) lines.push(`- Заметки: ${node.notes.replace(/\s+/g, ' ').trim()}`);
    const links = [...(outgoing.get(node.id) || []), ...(incoming.get(node.id) || [])];
    if (links.length) lines.push(`- Связи: ${links.join('; ')}`);
    lines.push('');
  });
  if (!source.nodes.length) lines.push('Пока нет задач.');
  return lines.join('\n');
}

function serializeState() {
  const now = new Date().toISOString();
  return JSON.stringify({
    format: 'node-plan',
    version: 1,
    title: state.title,
    createdAt: state.createdAt,
    updatedAt: now,
    exportedAt: now,
    readme: README_TEXT,
    summary_markdown: buildSummary(state),
    viewport: state.viewport,
    orientation: state.orientation,
    nodes: state.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      description: node.description,
      status: node.status,
      priority: node.priority,
      dueDate: node.dueDate,
      tags: node.tags,
      notes: node.notes,
      position: node.position,
      subtasks: node.subtasks,
    })),
    edges: state.edges.map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      type: edge.type,
      label: edge.label,
    })),
  }, null, 2);
}

function setSaveStatus(text, isError) {
  const el = $('save-status');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
}
function setStatus(text) {
  $('statusbar-text').textContent = text;
}

function scheduleSave() {
  commitHistory();
  setSaveStatus('Не сохранено…');
  clearTimeout(ui.saveTimer);
  ui.saveTimer = setTimeout(doSave, 700);
}

async function doSave() {
  clearTimeout(ui.saveTimer);
  const result = await window.planApi.save(serializeState());
  if (!result || !result.ok) {
    setSaveStatus('Ошибка сохранения', true);
    setStatus(result && result.error ? result.error : 'Не удалось сохранить данные');
    return;
  }
  const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  setSaveStatus(`Сохранено ${time}`);
}

/* ---------- история ---------- */

function snapshot() {
  return JSON.stringify({
    nodes: state.nodes,
    edges: state.edges,
    viewport: state.viewport,
    orientation: state.orientation,
  });
}
// Вызывается ДО изменения: фактический снимок фиксируется в commitHistory(),
// когда изменение уже применено (через scheduleSave).
function pushHistory() {
  historyPending = true;
}
function commitHistory() {
  if (!historyPending) return;
  historyPending = false;
  const snap = snapshot();
  if (history[historyIndex] === snap) return;
  history = history.slice(0, historyIndex + 1);
  history.push(snap);
  if (history.length > 60) history.shift();
  historyIndex = history.length - 1;
  updateHistoryButtons();
}
function applySnapshot(snap) {
  const parsed = JSON.parse(snap);
  state.nodes = parsed.nodes;
  state.edges = parsed.edges;
  state.viewport = parsed.viewport;
  state.orientation = parsed.orientation || 'vertical';
  indexNodes();
  ui.selectedNodeIds = new Set([...ui.selectedNodeIds].filter((id) => getNode(id)));
  if (!ui.selectedNodeIds.has(ui.selectedNodeId)) {
    ui.selectedNodeId = [...ui.selectedNodeIds].pop() || null;
  }
  if (!state.edges.some((edge) => edge.id === ui.selectedEdgeId)) ui.selectedEdgeId = null;
  updateViewport();
  renderAll();
  scheduleSave();
}
function undo() {
  commitHistory();
  if (historyIndex <= 0) return;
  historyIndex -= 1;
  applySnapshot(history[historyIndex]);
  updateHistoryButtons();
  setStatus('Отменено');
}
function redo() {
  commitHistory();
  if (historyIndex >= history.length - 1) return;
  historyIndex += 1;
  applySnapshot(history[historyIndex]);
  updateHistoryButtons();
  setStatus('Повторено');
}
function updateHistoryButtons() {
  $('btn-undo').disabled = historyIndex <= 0;
  $('btn-redo').disabled = historyIndex >= history.length - 1;
}

/* ---------- подзадачи ---------- */

function subtaskStats(node) {
  let total = 0;
  let done = 0;
  function walk(list) {
    list.forEach((item) => {
      total += 1;
      if (item.done) done += 1;
      walk(item.subtasks);
    });
  }
  walk(node.subtasks);
  return { total, done, percent: total ? Math.round((done / total) * 100) : 0 };
}
function newSubtask(title) {
  return { id: uid('s'), title: title || '', done: false, subtasks: [] };
}
function findSubtask(list, id, parentArray = list, parentItem = null) {
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (item.id === id) return { item, parentArray, parentItem, index };
    const found = findSubtask(item.subtasks, id, item.subtasks, item);
    if (found) return found;
  }
  return null;
}
function removeSubtask(list, id) {
  const index = list.findIndex((item) => item.id === id);
  if (index >= 0) {
    list.splice(index, 1);
    return true;
  }
  return list.some((item) => removeSubtask(item.subtasks, id));
}
function indentSubtask(node, id) {
  const location = findSubtask(node.subtasks, id);
  if (!location || location.index === 0) return false;
  const previous = location.parentArray[location.index - 1];
  location.parentArray.splice(location.index, 1);
  previous.subtasks.push(location.item);
  return true;
}
function outdentSubtask(node, id) {
  const location = findSubtask(node.subtasks, id);
  if (!location || !location.parentItem) return false;
  const parentLocation = findSubtask(node.subtasks, location.parentItem.id);
  if (!parentLocation) return false;
  location.parentArray.splice(location.index, 1);
  parentLocation.parentArray.splice(parentLocation.index + 1, 0, location.item);
  return true;
}
function flatSubtaskText(list, output) {
  list.forEach((item) => {
    output.push(item.title);
    flatSubtaskText(item.subtasks, output);
  });
  return output;
}

/* ---------- фильтры ---------- */

function nodeMatches(node) {
  const query = ui.search.trim().toLowerCase();
  if (query) {
    const text = [node.title, node.description, node.notes, ...node.tags, ...flatSubtaskText(node.subtasks, [])]
      .join(' ').toLowerCase();
    if (!text.includes(query)) return false;
  }
  if (ui.status !== 'all' && node.status !== ui.status) return false;
  if (ui.priority !== 'all' && node.priority !== ui.priority) return false;
  if (ui.overdue && !isOverdue(node)) return false;
  return true;
}
function matchIds() {
  return new Set(state.nodes.filter(nodeMatches).map((node) => node.id));
}

/* ---------- отрисовка ---------- */

let nodeOrder = new Map();
function indexNodes() {
  nodeIndex = new Map();
  nodeOrder = new Map();
  state.nodes.forEach((node, index) => {
    nodeIndex.set(node.id, node);
    nodeOrder.set(node.id, index);
  });
}
function getNode(id) {
  return nodeIndex.get(id) || null;
}
function getEdge(id) {
  return state.edges.find((edge) => edge.id === id) || null;
}

function nodeInnerHTML(node, index) {
  const stats = subtaskStats(node);
  const tags = node.tags.map((tag) => `<span class="node-tag">${esc(tag)}</span>`).join('');
  return `
    <div class="node-header">
      <span class="node-index">${index + 1}</span>
      <div class="node-title">${esc(node.title)}</div>
      <span class="node-status" data-status="${esc(node.status)}" title="${esc(STATUS_LABELS[node.status] || '')}"></span>
    </div>
    <div class="node-body">
      <div class="node-desc">${esc(node.description)}</div>
      ${stats.total ? `<div class="progress"><div class="progress-fill" style="width:${stats.percent}%"></div></div>
      <div class="progress-label">Подзадачи: ${stats.done}/${stats.total}</div>` : ''}
      ${(tags || node.dueDate) ? `<div class="node-meta">
        ${node.dueDate ? `<span class="node-due ${isOverdue(node) ? 'overdue' : ''}">◷ ${esc(node.dueDate)}</span>` : ''}
        ${tags}
      </div>` : ''}
    </div>
    <div class="port port-in" title="Входящие связи"></div>
    <div class="port port-out" title="Тяните, чтобы связать с другой задачей"></div>`;
}

function renderNodes() {
  indexNodes();
  const matched = matchIds();
  const hasQuery = !!ui.search.trim();
  const layer = $('nodes-layer');
  layer.innerHTML = state.nodes.map((node, index) => {
    const classes = ['node'];
    if (ui.selectedNodeIds.has(node.id)) classes.push('selected');
    if (!matched.has(node.id)) classes.push('dimmed');
    else if (hasQuery) classes.push('match');
    return `<div class="${classes.join(' ')}" data-id="${esc(node.id)}"
      style="transform:translate3d(${node.position.x}px,${node.position.y}px,0)">${nodeInnerHTML(node, index)}</div>`;
  }).join('');

  // Один проход чтения метрик после вставки — вместо десятков read на кадр.
  nodeElements = new Map();
  nodeMetrics = new Map();
  Array.from(layer.children).forEach((element) => {
    const id = element.dataset.id;
    nodeElements.set(id, element);
    nodeMetrics.set(id, { width: element.offsetWidth, height: element.offsetHeight });
  });
}

function updateNodeCard(id) {
  const el = nodeElements.get(id);
  const node = getNode(id);
  if (el && node) {
    el.innerHTML = nodeInnerHTML(node, nodeOrder.get(id) || 0);
    const metrics = { width: el.offsetWidth, height: el.offsetHeight };
    nodeMetrics.set(id, metrics);
  }
}

function nodeAnchor(node, side) {
  const metrics = nodeMetrics.get(node.id) || { width: 258, height: 140 };
  if (state.orientation === 'vertical') {
    const x = node.position.x + metrics.width / 2;
    return side === 'out'
      ? { x, y: node.position.y + metrics.height + 1 }
      : { x, y: node.position.y - 1 };
  }
  if (side === 'out') return { x: node.position.x + metrics.width + 1, y: node.position.y + 27 };
  return { x: node.position.x - 1, y: node.position.y + 27 };
}
function curvePath(a, b) {
  if (state.orientation === 'vertical') {
    const bend = Math.min(45, Math.max(8, Math.abs(b.y - a.y) * 0.5));
    return `M ${a.x} ${a.y} C ${a.x} ${a.y + bend}, ${b.x} ${b.y - bend}, ${b.x} ${b.y}`;
  }
  const bend = Math.max(60, Math.min(220, Math.abs(b.x - a.x) * 0.55));
  return `M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`;
}
function edgeGeometry(edge) {
  const from = getNode(edge.from);
  const to = getNode(edge.to);
  if (!from || !to) return null;
  const a = nodeAnchor(from, 'out');
  const b = nodeAnchor(to, 'in');
  return { a, b, d: curvePath(a, b) };
}

function getCanvasRect() {
  if (!canvasRectCache) canvasRectCache = $('canvas').getBoundingClientRect();
  return canvasRectCache;
}

// Держим SVG-слой размером с реальное содержимое, а не 100000×100000.
function updateSvgBounds() {
  if (!state.nodes.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  state.nodes.forEach((node) => {
    const metrics = nodeMetrics.get(node.id) || { width: 258, height: 140 };
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + metrics.width);
    maxY = Math.max(maxY, node.position.y + metrics.height);
  });
  const padding = 1200;
  minX -= padding;
  minY -= padding;
  maxX += padding;
  maxY += padding;
  const svg = $('edges');
  svg.setAttribute('viewBox', `${minX} ${minY} ${maxX - minX} ${maxY - minY}`);
  svg.style.left = `${minX}px`;
  svg.style.top = `${minY}px`;
  svg.style.width = `${maxX - minX}px`;
  svg.style.height = `${maxY - minY}px`;
}

function renderEdges() {
  updateSvgBounds();
  const matched = matchIds();
  const parts = [];
  state.edges.forEach((edge) => {
    const geometry = edgeGeometry(edge);
    if (!geometry) return;
    const classes = ['edge'];
    if (edge.id === ui.selectedEdgeId) classes.push('selected');
    if (!matched.has(edge.from) || !matched.has(edge.to)) classes.push('dimmed');
    const label = edge.label || EDGE_LABELS[edge.type];
    parts.push(`<g class="${classes.join(' ')}" data-edge="${esc(edge.id)}">
      <path class="edge-hit" d="${geometry.d}"></path>
      <path class="edge-line" d="${geometry.d}"></path>
      ${label ? `<text class="edge-label" x="${(geometry.a.x + geometry.b.x) / 2}" y="${(geometry.a.y + geometry.b.y) / 2 - 8}" text-anchor="middle">${esc(label)}</text>` : ''}
    </g>`);
  });
  if (ui.connecting) {
    const from = getNode(ui.connecting.from);
    if (from) {
      parts.push(`<path class="edge-temp" d="${curvePath(nodeAnchor(from, 'out'), { x: ui.connecting.x, y: ui.connecting.y })}"></path>`);
    }
  }
  const svg = $('edges');
  svg.innerHTML = parts.join('');
  edgeElements = new Map();
  state.edges.forEach((edge) => {
    const group = svg.querySelector(`g[data-edge="${CSS.escape(edge.id)}"]`);
    if (!group) return;
    edgeElements.set(edge.id, {
      group,
      hit: group.querySelector('.edge-hit'),
      line: group.querySelector('.edge-line'),
      label: group.querySelector('.edge-label'),
    });
  });
  tempEdgeElement = svg.querySelector('.edge-temp');
}

// Смена выделения/фильтров не требует пересборки SVG.
function updateEdgeClasses() {
  const matched = matchIds();
  state.edges.forEach((edge) => {
    const record = edgeElements.get(edge.id);
    if (!record) return;
    record.group.classList.toggle('selected', edge.id === ui.selectedEdgeId);
    record.group.classList.toggle('dimmed', !matched.has(edge.from) || !matched.has(edge.to));
  });
}

// Во время перетаскивания меняем только атрибуты path — без пересборки SVG.
function updateEdgeGeometry() {
  state.edges.forEach((edge) => {
    const elements = edgeElements.get(edge.id);
    if (!elements) return;
    const geometry = edgeGeometry(edge);
    if (!geometry) return;
    elements.hit.setAttribute('d', geometry.d);
    elements.line.setAttribute('d', geometry.d);
    if (elements.label) {
      elements.label.setAttribute('x', (geometry.a.x + geometry.b.x) / 2);
      elements.label.setAttribute('y', (geometry.a.y + geometry.b.y) / 2 - 8);
    }
  });
  if (ui.connecting && tempEdgeElement) {
    const from = getNode(ui.connecting.from);
    if (from) {
      tempEdgeElement.setAttribute('d', curvePath(
        nodeAnchor(from, 'out'), { x: ui.connecting.x, y: ui.connecting.y },
      ));
    }
  }
}
function scheduleEdgeRender() {
  if (edgeFrame) return;
  edgeFrame = requestAnimationFrame(() => {
    edgeFrame = 0;
    updateEdgeGeometry();
  });
}

function updateViewport() {
  const { x, y, zoom } = state.viewport;
  $('viewport').style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  $('zoom-label').textContent = `${Math.round(zoom * 100)}%`;
}

function subtasksHTML(list, depth = 0) {
  return list.map((sub) => `
    <div>
      <div class="subtask-row ${sub.done ? 'done' : ''}" data-subid="${esc(sub.id)}">
        <input type="checkbox" data-action="sub-check" ${sub.done ? 'checked' : ''} title="Выполнено">
        <input type="text" data-action="sub-title" value="${esc(sub.title)}" placeholder="Подзадача">
        <span class="subtask-tools">
          <button type="button" data-action="sub-add" data-parent="${esc(sub.id)}" title="Вложенная подзадача">＋</button>
          <button type="button" class="del" data-action="sub-del" data-id="${esc(sub.id)}" title="Удалить">×</button>
        </span>
      </div>
      ${sub.subtasks.length ? `<div class="subtask-children">${subtasksHTML(sub.subtasks, depth + 1)}</div>` : ''}
    </div>`).join('');
}

function allTags() {
  const counts = new Map();
  state.nodes.forEach((node) => {
    node.tags.forEach((tag) => {
      if (tag) counts.set(tag, (counts.get(tag) || 0) + 1);
    });
  });
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'))
    .map(([tag, count]) => ({ tag, count }));
}

function hideTagSuggestions() {
  const box = $('tag-suggest');
  if (box) box.style.display = 'none';
  tagSuggestItems = [];
  tagSuggestInput = null;
}

function updateTagSuggestions(input) {
  const box = $('tag-suggest');
  if (!box) return;
  const parts = input.value.split(',');
  const typed = parts[parts.length - 1].trim().toLowerCase();
  const used = new Set(parts.map((part) => part.trim().toLowerCase()).filter(Boolean));
  const suggestions = allTags().filter((item) =>
    !used.has(item.tag.toLowerCase()) && (!typed || item.tag.toLowerCase().includes(typed)));
  tagSuggestItems = suggestions.slice(0, 8);
  tagSuggestIndex = 0;
  tagSuggestInput = input;
  if (!tagSuggestItems.length) {
    hideTagSuggestions();
    return;
  }
  box.innerHTML = tagSuggestItems.map((item, index) => `
    <div class="tag-suggest-item ${index === 0 ? 'active' : ''}" data-tag="${esc(item.tag)}">
      <span>${esc(item.tag)}</span><span class="tag-suggest-count">${item.count}</span>
    </div>`).join('');
  const rect = input.getBoundingClientRect();
  box.style.left = `${rect.left}px`;
  box.style.top = `${rect.bottom + 4}px`;
  box.style.minWidth = `${Math.max(180, rect.width)}px`;
  box.style.display = 'block';
}

function acceptTagSuggestion(tag) {
  const input = tagSuggestInput;
  if (!input || !tag) return;
  const parts = input.value.split(',');
  parts[parts.length - 1] = tag;
  input.value = `${parts.map((part) => part.trim()).filter(Boolean).join(', ')}, `;
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function moveTagSuggestion(step) {
  if (!tagSuggestItems.length) return;
  tagSuggestIndex = (tagSuggestIndex + step + tagSuggestItems.length) % tagSuggestItems.length;
  document.querySelectorAll('#tag-suggest .tag-suggest-item').forEach((item, index) => {
    item.classList.toggle('active', index === tagSuggestIndex);
  });
}

function renderInspector() {
  const panel = $('inspector');
  hideTagSuggestions();
  const selected = [...ui.selectedNodeIds].map(getNode).filter(Boolean);
  if (selected.length > 1) {
    panel.innerHTML = `
      <div class="inspector-head">
        <span class="node-index">${selected.length}</span>
        <div>
          <div class="inspector-kicker">ГРУППА</div>
          <h2>Выбрано задач: ${selected.length}</h2>
        </div>
      </div>
      <div class="progress-caption">Shift+клик — добавить или убрать задачу. Перетаскивание переместит всю группу.</div>

      <div class="section">
        <span class="section-title">ИЗМЕНИТЬ ДЛЯ ВСЕЙ ГРУППЫ</span>
        <div class="form-group">
          <label for="batch-status">Статус</label>
          <select id="batch-status" class="field">
            <option value="">Не менять</option>
            ${Object.entries(STATUS_LABELS).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="batch-priority">Приоритет</label>
          <select id="batch-priority" class="field">
            <option value="">Не менять</option>
            ${Object.entries(PRIORITY_LABELS).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="batch-tags">Метки</label>
          <input id="batch-tags" class="field" placeholder="тег1, тег2">
          <div class="link-add">
            <button type="button" class="mini-btn" data-action="batch-tags-replace">Заменить</button>
            <button type="button" class="mini-btn" data-action="batch-tags-add">Добавить</button>
          </div>
        </div>
      </div>

      <div class="section">
        <button type="button" class="btn btn-wide" data-action="copy-selected">Копировать (Ctrl+C)</button>
        <button type="button" class="btn btn-wide" data-action="cut-selected">Вырезать (Ctrl+X)</button>
        <button type="button" id="btn-delete-node" class="btn danger btn-wide">Удалить выбранные (${selected.length})</button>
      </div>`;
    return;
  }
  const node = getNode(ui.selectedNodeId);
  if (!node) {
    panel.innerHTML = `<div class="inspector-empty">
      <div class="big">◇</div>
      <div>Выберите задачу на холсте,<br>чтобы настроить её.</div>
      <p>Или нажмите <b>+ Задача</b> на панели выше.</p>
    </div>`;
    return;
  }
  const index = state.nodes.indexOf(node) + 1;
  const stats = subtaskStats(node);
  const titleById = new Map(state.nodes.map((item) => [item.id, item.title]));
  const links = state.edges.filter((edge) => edge.from === node.id || edge.to === node.id);
  const linkRows = links.map((edge) => {
    const outgoing = edge.from === node.id;
    const otherId = outgoing ? edge.to : edge.from;
    return `<div class="link-row">
      <span class="arrow">${outgoing ? '→' : '←'}</span>
      <span class="link-title">${esc(titleById.get(otherId) || otherId)}</span>
      <span>${esc(EDGE_LABELS[edge.type] || edge.type)}</span>
      <button type="button" class="mini-btn red" data-action="link-del" data-id="${esc(edge.id)}" title="Удалить связь">×</button>
    </div>`;
  }).join('');
  const options = state.nodes.filter((item) => item.id !== node.id)
    .map((item) => `<option value="${esc(item.id)}">${esc(item.title)}</option>`).join('');

  panel.innerHTML = `
    <div class="inspector-head">
      <span class="node-index">${index}</span>
      <div>
        <div class="inspector-kicker">ЗАДАЧА</div>
        <h2>Настройки</h2>
      </div>
    </div>

    <div class="form-group">
      <label for="field-title">Название</label>
      <input id="field-title" class="field" data-field="title" value="${esc(node.title)}">
    </div>
    <div class="form-group">
      <label for="field-desc">Описание</label>
      <textarea id="field-desc" class="field" data-field="description" rows="3" placeholder="Что нужно сделать?">${esc(node.description)}</textarea>
    </div>
    <div class="form-grid">
      <div class="form-group">
        <label for="field-status">Статус</label>
        <select id="field-status" class="field" data-field="status">
          ${Object.entries(STATUS_LABELS).map(([value, label]) => `<option value="${value}" ${node.status === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label for="field-priority">Приоритет</label>
        <select id="field-priority" class="field" data-field="priority">
          ${Object.entries(PRIORITY_LABELS).map(([value, label]) => `<option value="${value}" ${node.priority === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="form-grid">
      <div class="form-group">
        <label for="field-due">Срок</label>
        <input id="field-due" class="field" type="date" data-field="dueDate" value="${esc(node.dueDate || '')}">
      </div>
      <div class="form-group">
        <label for="field-tags">Метки</label>
        <input id="field-tags" class="field" data-field="tags" value="${esc(node.tags.join(', '))}" placeholder="через запятую">
      </div>
    </div>
    <div class="form-group">
      <label for="field-notes">Заметки</label>
      <textarea id="field-notes" class="field" data-field="notes" rows="2" placeholder="Дополнительно">${esc(node.notes)}</textarea>
    </div>

    <div class="section">
      <div class="section-header">
        <span class="section-title">ПОДЗАДАЧИ</span>
        <button type="button" class="mini-btn" data-action="sub-add" data-parent="">+ Добавить</button>
      </div>
      <div class="progress-large"><div class="progress-fill" style="width:${stats.percent}%"></div></div>
      <div class="progress-caption">${stats.done} из ${stats.total} выполнено${stats.total ? ` · ${stats.percent}%` : ''}</div>
      <div class="subtask-tree">${subtasksHTML(node.subtasks)}</div>
      ${state.nodes.length > 1 ? '<div class="progress-caption">Enter — новая подзадача, Tab — вложить, Shift+Tab — поднять</div>' : ''}
    </div>

    <div class="section">
      <div class="section-header">
        <span class="section-title">СВЯЗИ (${links.length})</span>
        <button type="button" class="mini-btn" data-action="add-child" title="Создать ответвление от этой задачи">+ Дочерняя</button>
      </div>
      ${linkRows || '<div class="progress-caption">Связей пока нет. Создайте дочернюю задачу или тяните порт ➜ к порту ● другой карточки.</div>'}
      ${options ? `<div class="link-add">
        <select id="link-node">${options}</select>
        <select id="link-type">
          <option value="sequence">дальше</option>
          <option value="blocking">блокирует</option>
          <option value="related">связано</option>
        </select>
        <button type="button" class="mini-btn" data-action="link-add">＋</button>
      </div>` : ''}
    </div>

    <div class="section">
      <button type="button" id="btn-delete-node" class="btn danger btn-wide">Удалить задачу</button>
    </div>`;
}

function renderStats() {
  const nodes = state.nodes;
  const done = nodes.filter((node) => node.status === 'done').length;
  const active = nodes.filter((node) => node.status === 'in_progress').length;
  const overdue = nodes.filter(isOverdue).length;
  const percent = nodes.length
    ? Math.round(nodes.reduce((sum, node) => sum + subtaskStats(node).percent, 0) / nodes.length)
    : 0;
  $('stats').innerHTML = `
    <div class="stat"><b>${nodes.length}</b><span>всего задач</span></div>
    <div class="stat"><b>${active}</b><span>в работе</span></div>
    <div class="stat done"><b>${done}</b><span>выполнено</span></div>
    <div class="stat overdue"><b>${overdue}</b><span>просрочено</span></div>
    <div class="stat"><b>${percent}%</b><span>средний прогресс</span></div>
    <div class="stat"><b>${state.edges.length}</b><span>связей</span></div>`;
  $('statusbar-count').textContent = `${state.nodes.length} задач · ${state.edges.length} связей`;
}

function renderAll() {
  document.body.classList.toggle('vertical', state.orientation === 'vertical');
  $('btn-orient').textContent = state.orientation === 'vertical' ? '↕' : '↔';
  renderNodes();
  renderEdges();
  renderInspector();
  renderStats();
  updateViewport();
  updateHistoryButtons();
}

/* ---------- действия ---------- */

function syncSelectionClasses() {
  document.querySelectorAll('.node').forEach((el) => {
    el.classList.toggle('selected', ui.selectedNodeIds.has(el.dataset.id));
  });
}
function selectNode(id, additive = false) {
  if (!additive) ui.selectedNodeIds.clear();
  if (!id) {
    ui.selectedNodeId = null;
  } else if (additive && ui.selectedNodeIds.has(id)) {
    ui.selectedNodeIds.delete(id);
  } else {
    ui.selectedNodeIds.add(id);
  }
  if (!ui.selectedNodeIds.has(ui.selectedNodeId)) {
    ui.selectedNodeId = [...ui.selectedNodeIds].pop() || null;
  }
  ui.selectedEdgeId = null;
  syncSelectionClasses();
  updateEdgeClasses();
  renderInspector();
  if (ui.selectedNodeIds.size > 1) setStatus(`Выбрано задач: ${ui.selectedNodeIds.size}`);
  else setStatus(ui.selectedNodeId ? `Выбрана задача: ${getNode(ui.selectedNodeId).title}` : 'Готово');
}
function selectAllNodes() {
  ui.selectedNodeIds = new Set(state.nodes.map((node) => node.id));
  ui.selectedNodeId = state.nodes.length ? state.nodes[state.nodes.length - 1].id : null;
  ui.selectedEdgeId = null;
  syncSelectionClasses();
  updateEdgeClasses();
  renderInspector();
  setStatus(`Выбрано задач: ${ui.selectedNodeIds.size}`);
}
function selectEdge(id) {
  ui.selectedEdgeId = id;
  ui.selectedNodeIds.clear();
  ui.selectedNodeId = null;
  syncSelectionClasses();
  updateEdgeClasses();
  renderInspector();
  setStatus('Выбрана связь — Delete для удаления');
}
function deselect() {
  selectNode(null);
}

function addNode(x, y) {
  pushHistory();
  const node = {
    id: uid('n'),
    title: 'Новая задача',
    description: '',
    status: 'todo',
    priority: 'medium',
    dueDate: null,
    tags: [],
    notes: '',
    position: { x: Math.round(x), y: Math.round(y) },
    subtasks: [],
  };
  state.nodes.push(node);
  indexNodes();
  ui.selectedNodeIds = new Set([node.id]);
  ui.selectedNodeId = node.id;
  ui.selectedEdgeId = null;
  renderAll();
  scheduleSave();
  setStatus('Создана новая задача');
  requestAnimationFrame(() => {
    const field = $('field-title');
    if (field) {
      field.focus();
      field.select();
    }
  });
}

function addNodeInCenter() {
  const rect = getCanvasRect();
  const world = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  const offset = (state.nodes.length % 5) * 26;
  addNode(world.x - 129 + offset, world.y - 70 + offset);
}

function deleteNode(id) {
  const node = getNode(id);
  if (!node) return;
  pushHistory();
  state.nodes = state.nodes.filter((item) => item.id !== id);
  state.edges = state.edges.filter((edge) => edge.from !== id && edge.to !== id);
  ui.selectedNodeIds.delete(id);
  if (ui.selectedNodeId === id) ui.selectedNodeId = [...ui.selectedNodeIds].pop() || null;
  renderAll();
  scheduleSave();
  setStatus(`Удалена задача: ${node.title}`);
}

function deleteSelection() {
  if (ui.selectedEdgeId) {
    deleteEdge(ui.selectedEdgeId);
    return;
  }
  if (!ui.selectedNodeIds.size) return;
  const count = ui.selectedNodeIds.size;
  pushHistory();
  const ids = new Set(ui.selectedNodeIds);
  state.nodes = state.nodes.filter((node) => !ids.has(node.id));
  state.edges = state.edges.filter((edge) => !ids.has(edge.from) && !ids.has(edge.to));
  ui.selectedNodeIds.clear();
  ui.selectedNodeId = null;
  renderAll();
  scheduleSave();
  setStatus(`Удалено задач: ${count}`);
}

function cloneSubtasks(list) {
  return list.map((sub) => ({
    ...clone(sub),
    id: uid('s'),
    subtasks: cloneSubtasks(sub.subtasks),
  }));
}

function copySelection(cut) {
  if (!ui.selectedNodeIds.size) {
    setStatus('Выберите задачи для копирования');
    return;
  }
  const ids = new Set(ui.selectedNodeIds);
  ui.clipboard = {
    nodes: state.nodes.filter((node) => ids.has(node.id)).map(clone),
    edges: state.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)).map(clone),
  };
  if (cut) deleteSelection();
  setStatus(cut ? `Вырезано задач: ${ids.size}` : `Скопировано задач: ${ids.size}`);
}

function pasteClipboard() {
  if (!ui.clipboard || !ui.clipboard.nodes.length) {
    setStatus('Буфер пуст');
    return;
  }
  pushHistory();
  ui.pasteCount += 1;
  const shift = (ui.pasteCount % 6) * 30;
  const idMap = new Map();
  const pasted = ui.clipboard.nodes.map((node) => {
    const copy = {
      ...clone(node),
      id: uid('n'),
      position: { x: node.position.x + 40 + shift, y: node.position.y + 40 + shift },
      subtasks: cloneSubtasks(node.subtasks),
    };
    idMap.set(node.id, copy.id);
    return copy;
  });
  const pastedEdges = ui.clipboard.edges.map((edge) => ({
    ...clone(edge),
    id: uid('e'),
    from: idMap.get(edge.from),
    to: idMap.get(edge.to),
  })).filter((edge) => edge.from && edge.to);
  state.nodes.push(...pasted);
  state.edges.push(...pastedEdges);
  ui.selectedNodeIds = new Set(pasted.map((node) => node.id));
  ui.selectedNodeId = pasted[pasted.length - 1].id;
  ui.selectedEdgeId = null;
  renderAll();
  scheduleSave();
  setStatus(`Вставлено задач: ${pasted.length}`);
}

function applyBatch(field, value) {
  if (!value || !ui.selectedNodeIds.size) return;
  pushHistory();
  ui.selectedNodeIds.forEach((id) => {
    const node = getNode(id);
    if (node) node[field] = value;
  });
  renderAll();
  scheduleSave();
  setStatus(`Изменено задач: ${ui.selectedNodeIds.size}`);
}

function parseTags(text) {
  return text.split(',').map((tag) => tag.trim()).filter(Boolean);
}

function applyBatchTags(replace) {
  const input = $('batch-tags');
  if (!input || !ui.selectedNodeIds.size) return;
  const tags = parseTags(input.value);
  pushHistory();
  ui.selectedNodeIds.forEach((id) => {
    const node = getNode(id);
    if (!node) return;
    node.tags = replace ? tags : [...new Set([...node.tags, ...tags])];
  });
  renderAll();
  scheduleSave();
  setStatus(`Метки обновлены у задач: ${ui.selectedNodeIds.size}`);
}

// Ищет свободное место рядом с родителем, не переставляя остальные узлы.
function findFreePosition(preferred, axis) {
  const offsets = [0, 300, -300, 600, -600, 900, -900, 1200, -1200];
  for (const delta of offsets) {
    const x = axis === 'x' ? preferred.x + delta : preferred.x;
    const y = axis === 'y' ? preferred.y + delta : preferred.y;
    const occupied = state.nodes.some((node) =>
      Math.abs(node.position.x - x) < 240 && Math.abs(node.position.y - y) < 155);
    if (!occupied) return { x, y };
  }
  return preferred;
}

function addChildNode(parentId) {
  const parent = getNode(parentId);
  if (!parent) return;
  pushHistory();
  const vertical = state.orientation === 'vertical';
  const preferred = vertical
    ? { x: parent.position.x, y: parent.position.y + 235 }
    : { x: parent.position.x + 310, y: parent.position.y };
  const child = {
    id: uid('n'),
    title: 'Новая задача',
    description: '',
    status: 'todo',
    priority: 'medium',
    dueDate: null,
    tags: [],
    notes: '',
    position: findFreePosition(preferred, vertical ? 'x' : 'y'),
    subtasks: [],
  };
  state.nodes.push(child);
  state.edges.push({ id: uid('e'), from: parentId, to: child.id, type: 'sequence', label: '' });
  indexNodes();
  ui.selectedNodeIds = new Set([child.id]);
  ui.selectedNodeId = child.id;
  ui.selectedEdgeId = null;
  renderAll();
  scheduleSave();
  setStatus('Добавлена дочерняя задача — остальные позиции сохранены');
  requestAnimationFrame(() => {
    const field = $('field-title');
    if (field) {
      field.focus();
      field.select();
    }
  });
}

function addEdge(from, to, type) {
  if (!getNode(from) || !getNode(to) || from === to) return;
  if (state.edges.some((edge) => edge.from === from && edge.to === to)) {
    setStatus('Такая связь уже есть');
    return;
  }
  pushHistory();
  state.edges.push({ id: uid('e'), from, to, type: type || 'sequence', label: '' });
  renderEdges();
  renderInspector();
  renderStats();
  scheduleSave();
  setStatus('Связь создана');
}

function deleteEdge(id) {
  if (!getEdge(id)) return;
  pushHistory();
  state.edges = state.edges.filter((edge) => edge.id !== id);
  ui.selectedEdgeId = null;
  renderEdges();
  renderInspector();
  renderStats();
  scheduleSave();
  setStatus('Связь удалена');
}

async function exportBoard() {
  const result = await window.planApi.exportFile(serializeState(), `node-plan-${todayString()}.json`);
  if (!result || !result.ok) {
    setStatus(result && result.error ? result.error : 'Не удалось выгрузить файл');
    return;
  }
  if (!result.canceled) setStatus(`Экспорт: ${result.file}`);
}

async function importBoard() {
  const result = await window.planApi.importFile();
  if (!result || !result.ok) {
    setStatus(result && result.error ? result.error : 'Не удалось прочитать файл');
    return;
  }
  if (result.canceled) return;
  let raw;
  try {
    raw = JSON.parse(result.text);
  } catch (error) {
    window.alert(`Не удалось разобрать JSON:\n${error.message}`);
    return;
  }
  let next;
  try {
    next = normalizeState(raw);
  } catch (error) {
    window.alert(`Не удалось импортировать план:\n${error.message}`);
    return;
  }
  if (!window.confirm(`Заменить текущий план (${state.nodes.length} задач) планом из файла (${next.nodes.length} задач)?`)) return;
  pushHistory();
  state = next;
  ui.selectedNodeId = null;
  ui.selectedNodeIds.clear();
  ui.selectedEdgeId = null;
  renderAll();
  scheduleSave();
  setStatus(`Импорт: ${result.file}`);
}

/* ---------- адаптация холста ---------- */

function screenToWorld(clientX, clientY) {
  const rect = getCanvasRect();
  return {
    x: (clientX - rect.left - state.viewport.x) / state.viewport.zoom,
    y: (clientY - rect.top - state.viewport.y) / state.viewport.zoom,
  };
}

function zoomAt(factor, clientX, clientY) {
  const rect = getCanvasRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const world = {
    x: (px - state.viewport.x) / state.viewport.zoom,
    y: (py - state.viewport.y) / state.viewport.zoom,
  };
  const zoom = clamp(state.viewport.zoom * factor, 0.25, 2.5);
  state.viewport.zoom = zoom;
  state.viewport.x = px - world.x * zoom;
  state.viewport.y = py - world.y * zoom;
  updateViewport();
  scheduleSave();
}

function autoLayout(recordHistory = true) {
  if (!state.nodes.length) return;
  if (recordHistory) pushHistory();

  const vertical = state.orientation === 'vertical';
  const nodeSize = vertical ? 258 : 140;
  const siblingGap = vertical ? 45 : 85;
  const levelSize = vertical ? 235 : 310;

  const childrenMap = new Map();
  const incoming = new Map();
  state.nodes.forEach((node) => {
    childrenMap.set(node.id, []);
    incoming.set(node.id, 0);
  });
  state.edges.forEach((edge) => {
    if (!childrenMap.has(edge.from) || !incoming.has(edge.to)) return;
    const kids = childrenMap.get(edge.from);
    if (!kids.includes(edge.to)) kids.push(edge.to);
    incoming.set(edge.to, incoming.get(edge.to) + 1);
  });

  const widthCache = new Map();
  function measure(id, visiting) {
    if (widthCache.has(id)) return widthCache.get(id);
    if (visiting.has(id)) return nodeSize;
    visiting.add(id);
    const kids = childrenMap.get(id) || [];
    let total = nodeSize;
    if (kids.length) {
      const sum = kids.reduce((acc, kid) => acc + measure(kid, new Set(visiting)), 0)
        + siblingGap * (kids.length - 1);
      total = Math.max(total, sum);
    }
    widthCache.set(id, total);
    return total;
  }

  const placed = new Set();
  function place(id, depth, offset, visiting) {
    if (placed.has(id) || visiting.has(id)) return;
    placed.add(id);
    const node = getNode(id);
    const size = measure(id, new Set(visiting));
    node.position = vertical
      ? { x: Math.round(offset), y: Math.round(depth * levelSize) }
      : { x: Math.round(depth * levelSize), y: Math.round(offset) };
    const kids = (childrenMap.get(id) || []).filter((kid) => !placed.has(kid) && !visiting.has(kid));
    if (!kids.length) return;
    const path = new Set([...visiting, id]);
    const kidsSize = kids.reduce((acc, kid) => acc + measure(kid, new Set(path)), 0)
      + siblingGap * (kids.length - 1);
    let cursor = offset + size / 2 - kidsSize / 2;
    kids.forEach((kid) => {
      const kidSize = measure(kid, new Set(path));
      place(kid, depth + 1, cursor, path);
      cursor += kidSize + siblingGap;
    });
  }

  let roots = state.nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
  if (!roots.length) {
    const best = state.nodes.reduce((a, b) =>
      (childrenMap.get(b.id).length > childrenMap.get(a.id).length ? b : a));
    roots = [best.id];
  }
  let cursor = 0;
  roots.forEach((id) => {
    if (placed.has(id)) return;
    place(id, 0, cursor, new Set());
    cursor += measure(id, new Set()) + siblingGap * 2;
  });

  // Узлы из циклов и узлы без connections, не вошедшие в деревья.
  const lastOffset = state.nodes.reduce((max, node) =>
    Math.max(max, vertical ? node.position.y : node.position.x), 0);
  state.nodes.filter((node) => !placed.has(node.id)).forEach((node, index) => {
    const offset = index * (nodeSize + siblingGap);
    node.position = vertical
      ? { x: offset, y: Math.round(lastOffset + levelSize) }
      : { x: Math.round(lastOffset + levelSize), y: offset };
  });

  renderAll();
  fitView();
  setStatus(state.orientation === 'vertical' ? 'Дерево сверху вниз' : 'Дерево слева направо');
}

function fitView() {
  if (!state.nodes.length) {
    state.viewport = { x: 60, y: 70, zoom: 1 };
    updateViewport();
    scheduleSave();
    return;
  }
  const rect = getCanvasRect();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  state.nodes.forEach((node) => {
    const metrics = nodeMetrics.get(node.id) || { width: 258, height: 140 };
    const width = metrics.width;
    const height = metrics.height;
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + width);
    maxY = Math.max(maxY, node.position.y + height);
  });
  const padding = 90;
  const zoom = clamp(Math.min(
    (rect.width - padding * 2) / Math.max(1, maxX - minX),
    (rect.height - padding * 2) / Math.max(1, maxY - minY),
  ), 0.25, 1.4);
  state.viewport.zoom = zoom;
  state.viewport.x = (rect.width - (maxX - minX) * zoom) / 2 - minX * zoom;
  state.viewport.y = (rect.height - (maxY - minY) * zoom) / 2 - minY * zoom;
  updateViewport();
  scheduleSave();
}

/* ---------- события холста ---------- */

function onCanvasPointerDown(event) {
  if (event.button !== 0) return;
  const outPort = event.target.closest('.port-out');
  if (outPort && outPort.closest('.node')) {
    event.preventDefault();
    const world = screenToWorld(event.clientX, event.clientY);
    ui.connecting = { from: outPort.closest('.node').dataset.id, x: world.x, y: world.y };
    renderEdges();
    return;
  }
  const nodeElement = event.target.closest('.node');
  if (nodeElement) {
    event.preventDefault();
    const node = getNode(nodeElement.dataset.id);
    if (!node) return;
    if (event.shiftKey) {
      selectNode(node.id, true);
      return;
    }
    if (!ui.selectedNodeIds.has(node.id)) selectNode(node.id);
    const ids = [...ui.selectedNodeIds].filter((id) => getNode(id));
    pushHistory();
    ui.drag = {
      ids,
      startX: event.clientX,
      startY: event.clientY,
      origins: ids.map((id) => ({ id, x: getNode(id).position.x, y: getNode(id).position.y })),
    };
    return;
  }
  const edgeElement = event.target.closest('.edge');
  if (edgeElement) {
    selectEdge(edgeElement.dataset.edge);
    return;
  }
  if (event.ctrlKey) {
    event.preventDefault();
    ui.marquee = {
      startX: event.clientX,
      startY: event.clientY,
      additive: event.shiftKey,
      base: new Set(ui.selectedNodeIds),
      rects: Array.from(nodeElements.entries()).map(([id, element]) => ({
        id, rect: element.getBoundingClientRect(),
      })),
    };
    $('marquee').style.display = 'block';
    updateMarquee(event.clientX, event.clientY);
    return;
  }
  deselect();
  ui.pan = {
    startX: event.clientX,
    startY: event.clientY,
    originX: state.viewport.x,
    originY: state.viewport.y,
  };
  $('canvas').classList.add('panning');
}

function updateMarquee(clientX, clientY) {
  if (!ui.marquee) return;
  const canvasRect = getCanvasRect();
  const left = Math.min(ui.marquee.startX, clientX);
  const top = Math.min(ui.marquee.startY, clientY);
  const right = Math.max(ui.marquee.startX, clientX);
  const bottom = Math.max(ui.marquee.startY, clientY);
  const box = $('marquee');
  box.style.left = `${left - canvasRect.left}px`;
  box.style.top = `${top - canvasRect.top}px`;
  box.style.width = `${right - left}px`;
  box.style.height = `${bottom - top}px`;

  const ids = ui.marquee.additive ? new Set(ui.marquee.base) : new Set();
  ui.marquee.rects.forEach(({ id, rect }) => {
    const intersects = rect.right >= left && rect.left <= right
      && rect.bottom >= top && rect.top <= bottom;
    if (intersects) ids.add(id);
  });
  ui.selectedNodeIds = ids;
  ui.selectedNodeId = [...ids].pop() || null;
  ui.selectedEdgeId = null;
  syncSelectionClasses();
}

function onPointerMove(event) {
  if (ui.marquee) {
    updateMarquee(event.clientX, event.clientY);
    return;
  }
  if (ui.drag) {
    const dx = (event.clientX - ui.drag.startX) / state.viewport.zoom;
    const dy = (event.clientY - ui.drag.startY) / state.viewport.zoom;
    ui.drag.origins.forEach((origin) => {
      const node = getNode(origin.id);
      if (!node) return;
      node.position.x = Math.round(origin.x + dx);
      node.position.y = Math.round(origin.y + dy);
      const el = nodeElements.get(node.id);
      if (el) {
        el.style.transform = `translate3d(${node.position.x}px,${node.position.y}px,0)`;
      }
    });
    scheduleEdgeRender();
    return;
  }
  if (ui.pan) {
    state.viewport.x = ui.pan.originX + event.clientX - ui.pan.startX;
    state.viewport.y = ui.pan.originY + event.clientY - ui.pan.startY;
    updateViewport();
    return;
  }
  if (ui.connecting) {
    const world = screenToWorld(event.clientX, event.clientY);
    ui.connecting.x = world.x;
    ui.connecting.y = world.y;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const inPort = target && target.closest ? target.closest('.port-in') : null;
    if (ui.connectTarget && ui.connectTarget !== inPort) {
      ui.connectTarget.classList.remove('connect-target');
      ui.connectTarget = null;
    }
    if (inPort && inPort.closest('.node').dataset.id !== ui.connecting.from) {
      inPort.classList.add('connect-target');
      ui.connectTarget = inPort;
    }
    scheduleEdgeRender();
  }
}

function onPointerUp(event) {
  if (ui.marquee) {
    updateMarquee(event.clientX, event.clientY);
    ui.marquee = null;
    $('marquee').style.display = 'none';
    updateEdgeClasses();
    renderInspector();
    setStatus(ui.selectedNodeIds.size ? `Выбрано задач: ${ui.selectedNodeIds.size}` : 'Готово');
    return;
  }
  if (ui.connecting) {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const inPort = target && target.closest ? target.closest('.port-in') : null;
    if (inPort && inPort.closest('.node')) {
      const to = inPort.closest('.node').dataset.id;
      addEdge(ui.connecting.from, to, 'sequence');
    }
    if (ui.connectTarget) {
      ui.connectTarget.classList.remove('connect-target');
      ui.connectTarget = null;
    }
    ui.connecting = null;
    renderEdges();
  }
  if (ui.drag) {
    ui.drag = null;
    scheduleSave();
  }
  if (ui.pan) {
    ui.pan = null;
    $('canvas').classList.remove('panning');
    scheduleSave();
  }
}

/* ---------- события инспектора ---------- */

function onInspectorInput(event) {
  const target = event.target;
  if (target.matches('[data-field="tags"], #batch-tags')) {
    updateTagSuggestions(target);
  }
  const node = getNode(ui.selectedNodeId);
  if (!node) return;

  if (target.dataset.action === 'sub-title') {
    const id = target.closest('[data-subid]').dataset.subid;
    const location = findSubtask(node.subtasks, id);
    if (location) {
      location.item.title = target.value;
      updateNodeCard(node.id);
      scheduleSave();
    }
    return;
  }
  const field = target.dataset.field;
  if (!field) return;
  if (field === 'title') node.title = target.value;
  if (field === 'description') node.description = target.value;
  if (field === 'notes') node.notes = target.value;
  if (field === 'dueDate') node.dueDate = target.value || null;
  if (field === 'tags') node.tags = target.value.split(',').map((tag) => tag.trim()).filter(Boolean);
  updateNodeCard(node.id);
  renderStats();
  scheduleSave();
}

function onInspectorChange(event) {
  const target = event.target;
  if (target.id === 'batch-status') {
    applyBatch('status', target.value);
    return;
  }
  if (target.id === 'batch-priority') {
    applyBatch('priority', target.value);
    return;
  }
  const node = getNode(ui.selectedNodeId);
  if (!node) return;

  if (target.dataset.action === 'sub-check') {
    const id = target.closest('[data-subid]').dataset.subid;
    const location = findSubtask(node.subtasks, id);
    if (location) {
      pushHistory(fieldSnapshot);
      location.item.done = target.checked;
      renderInspector();
      updateNodeCard(node.id);
      renderStats();
      scheduleSave();
    }
    fieldSnapshot = null;
    return;
  }
  if (fieldSnapshot && fieldSnapshot !== snapshot()) pushHistory(fieldSnapshot);
  fieldSnapshot = null;

  const field = target.dataset.field;
  if (field === 'status' || field === 'priority') {
    node[field] = target.value;
    renderInspector();
    updateNodeCard(node.id);
    renderStats();
    scheduleSave();
  }
}

function focusSubtask(id) {
  requestAnimationFrame(() => {
    const input = document.querySelector(`[data-subid="${CSS.escape(id)}"] input[type="text"]`);
    if (input) {
      input.focus();
      input.select();
    }
  });
}

function onInspectorClick(event) {
  if (event.target.closest('#btn-delete-node')) {
    deleteSelection();
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'copy-selected') {
    copySelection(false);
    return;
  }
  if (action === 'cut-selected') {
    copySelection(true);
    return;
  }
  if (action === 'batch-tags-replace') {
    applyBatchTags(true);
    return;
  }
  if (action === 'batch-tags-add') {
    applyBatchTags(false);
    return;
  }
  const node = getNode(ui.selectedNodeId);
  if (!node) return;

  if (action === 'add-child') {
    addChildNode(node.id);
    return;
  }
  if (action === 'sub-add') {
    pushHistory();
    const sub = newSubtask('');
    const parentId = button.dataset.parent;
    if (parentId) {
      const location = findSubtask(node.subtasks, parentId);
      if (!location) return;
      location.item.subtasks.push(sub);
    } else {
      node.subtasks.push(sub);
    }
    renderInspector();
    updateNodeCard(node.id);
    renderStats();
    scheduleSave();
    focusSubtask(sub.id);
    return;
  }
  if (action === 'sub-del') {
    pushHistory();
    removeSubtask(node.subtasks, button.dataset.id);
    renderInspector();
    updateNodeCard(node.id);
    renderStats();
    scheduleSave();
    return;
  }
  if (action === 'link-del') {
    deleteEdge(button.dataset.id);
    return;
  }
  if (action === 'link-add') {
    const target = $('link-node').value;
    const type = $('link-type').value;
    addEdge(node.id, target, type);
  }
}

function onInspectorKeydown(event) {
  const target = event.target;
  if (target.matches('[data-field="tags"], #batch-tags')) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveTagSuggestion(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && tagSuggestItems.length) {
      event.preventDefault();
      acceptTagSuggestion(tagSuggestItems[tagSuggestIndex].tag);
      return;
    }
    if (event.key === 'Escape') {
      hideTagSuggestions();
      return;
    }
  }
  if (target.dataset.action !== 'sub-title') return;
  const node = getNode(ui.selectedNodeId);
  if (!node) return;
  const id = target.closest('[data-subid]').dataset.subid;

  if (event.key === 'Enter') {
    event.preventDefault();
    pushHistory();
    const location = findSubtask(node.subtasks, id);
    if (!location) return;
    const sub = newSubtask('');
    location.parentArray.splice(location.index + 1, 0, sub);
    renderInspector();
    updateNodeCard(node.id);
    scheduleSave();
    focusSubtask(sub.id);
    return;
  }
  if (event.key === 'Tab') {
    event.preventDefault();
    const changed = event.shiftKey ? outdentSubtask(node, id) : indentSubtask(node, id);
    if (!changed) return;
    pushHistory();
    renderInspector();
    scheduleSave();
    focusSubtask(id);
  }
}

/* ---------- глобальные события ---------- */

function onKeyDown(event) {
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();

  // В полях ввода оставляем системные Ctrl+C/V/Z/A браузеру.
  if (typing && ctrl && ['z', 'y', 'c', 'v', 'x', 'a'].includes(key)) return;

  if (ctrl && key === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
    return;
  }
  if (ctrl && key === 'y') {
    event.preventDefault();
    redo();
    return;
  }
  if (ctrl && key === 'c') {
    event.preventDefault();
    copySelection(false);
    return;
  }
  if (ctrl && key === 'x') {
    event.preventDefault();
    copySelection(true);
    return;
  }
  if (ctrl && key === 'v') {
    event.preventDefault();
    pasteClipboard();
    return;
  }
  if (ctrl && key === 'a') {
    event.preventDefault();
    selectAllNodes();
    return;
  }
  if (ctrl && key === 's') {
    event.preventDefault();
    doSave();
    return;
  }
  if (ctrl && key === 'e') {
    event.preventDefault();
    exportBoard();
    return;
  }
  if (ctrl && key === 'o') {
    event.preventDefault();
    importBoard();
    return;
  }
  if (ctrl && event.key === '0') {
    event.preventDefault();
    state.viewport.zoom = 1;
    updateViewport();
    scheduleSave();
    return;
  }
  if (typing) return;

  if (event.key === 'Delete' || event.key === 'Backspace') {
    deleteSelection();
    return;
  }
  if (key === 'n' && !ctrl) {
    addNodeInCenter();
    return;
  }
  if (event.key === 'Escape') deselect();
}

function bindEvents() {
  const canvas = $('canvas');
  canvas.addEventListener('pointerdown', onCanvasPointerDown);
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX, event.clientY);
  }, { passive: false });
  canvas.addEventListener('dblclick', (event) => {
    if (event.target.closest('.node') || event.target.closest('.edge')) return;
    const world = screenToWorld(event.clientX, event.clientY);
    addNode(world.x - 129, world.y - 40);
  });
  canvas.addEventListener('contextmenu', (event) => {
    const edge = event.target.closest('.edge');
    if (edge) {
      event.preventDefault();
      deleteEdge(edge.dataset.edge);
    }
  });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('resize', () => { canvasRectCache = null; });
  window.addEventListener('keydown', onKeyDown);

  $('btn-add').addEventListener('click', addNodeInCenter);
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  $('btn-fit').addEventListener('click', fitView);
  $('btn-tree').addEventListener('click', () => {
    state.orientation = 'vertical';
    autoLayout();
  });
  $('btn-orient').addEventListener('click', () => {
    state.orientation = state.orientation === 'vertical' ? 'horizontal' : 'vertical';
    autoLayout();
  });
  $('btn-export').addEventListener('click', exportBoard);
  $('btn-import').addEventListener('click', importBoard);
  $('btn-folder').addEventListener('click', () => window.planApi.openDataFolder());
  $('zoom-in').addEventListener('click', () => {
    const rect = canvas.getBoundingClientRect();
    zoomAt(1.15, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });
  $('zoom-out').addEventListener('click', () => {
    const rect = canvas.getBoundingClientRect();
    zoomAt(1 / 1.15, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });
  $('zoom-reset').addEventListener('click', () => {
    const rect = canvas.getBoundingClientRect();
    zoomAt(1 / state.viewport.zoom, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });

  const inspector = $('inspector');
  inspector.addEventListener('focusin', (event) => {
    if (event.target.matches('input, textarea, select')) fieldSnapshot = snapshot();
  });
  inspector.addEventListener('pointerdown', (event) => {
    if (event.target.matches('input[type="checkbox"]')) fieldSnapshot = snapshot();
  });
  inspector.addEventListener('input', onInspectorInput);
  inspector.addEventListener('change', onInspectorChange);
  inspector.addEventListener('click', onInspectorClick);
  inspector.addEventListener('keydown', onInspectorKeydown);

  const tagBox = $('tag-suggest');
  tagBox.addEventListener('pointerdown', (event) => {
    const item = event.target.closest('.tag-suggest-item');
    if (!item) return;
    event.preventDefault();
    acceptTagSuggestion(item.dataset.tag);
  });
  inspector.addEventListener('focusout', (event) => {
    if (event.target.matches('[data-field="tags"], #batch-tags')) {
      setTimeout(hideTagSuggestions, 150);
    }
  });
  document.addEventListener('pointerdown', (event) => {
    const onSuggestion = event.target.closest && event.target.closest('.tag-suggest');
    const onTagInput = event.target.matches && event.target.matches('[data-field="tags"], #batch-tags');
    if (tagSuggestInput && !onSuggestion && !onTagInput) {
      hideTagSuggestions();
    }
  });

  let searchTimer = null;
  $('search').addEventListener('input', (event) => {
    ui.search = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      renderNodes();
      updateEdgeClasses();
    }, 80);
  });
  $('filter-status').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    ui.status = chip.dataset.status;
    document.querySelectorAll('#filter-status .chip').forEach((el) => el.classList.toggle('active', el === chip));
    renderNodes();
    updateEdgeClasses();
  });
  $('filter-priority').addEventListener('change', (event) => {
    ui.priority = event.target.value;
    renderNodes();
    updateEdgeClasses();
  });
  $('filter-overdue').addEventListener('change', (event) => {
    ui.overdue = event.target.checked;
    renderNodes();
    updateEdgeClasses();
  });
  $('filter-reset').addEventListener('click', () => {
    ui.search = '';
    ui.status = 'all';
    ui.priority = 'all';
    ui.overdue = false;
    $('search').value = '';
    $('filter-priority').value = 'all';
    $('filter-overdue').checked = false;
    document.querySelectorAll('#filter-status .chip').forEach((el) => el.classList.toggle('active', el.dataset.status === 'all'));
    renderNodes();
    updateEdgeClasses();
  });
  $('btn-clear').addEventListener('click', () => {
    if (!state.nodes.length) return;
    if (!window.confirm(`Удалить все задачи (${state.nodes.length}) и связи (${state.edges.length})?`)) return;
    pushHistory();
    state.nodes = [];
    state.edges = [];
    ui.selectedNodeId = null;
    ui.selectedNodeIds.clear();
    ui.selectedEdgeId = null;
    renderAll();
    scheduleSave();
    setStatus('План очищен');
  });
}

function seedDemo() {
  freshSeed = true;
  const first = {
    id: uid('n'), title: 'Пример: спланировать проект',
    description: 'Двойной клик по полю создаёт задачу. Выделите её и заполните настройки справа.',
    status: 'in_progress', priority: 'high', dueDate: null, tags: ['пример'], notes: '',
    position: { x: 80, y: 90 },
    subtasks: [
      { id: uid('s'), title: 'Описать цель', done: true, subtasks: [] },
      { id: uid('s'), title: 'Разбить на шаги', done: false, subtasks: [
        { id: uid('s'), title: 'Собрать требования', done: false, subtasks: [] },
        { id: uid('s'), title: 'Оценить сроки', done: false, subtasks: [] },
      ] },
    ],
  };
  const second = {
    id: uid('n'), title: 'Следующий шаг',
    description: 'Свяжите задачи: потяните порт ➜ справа на карточке к порту ● слева.',
    status: 'todo', priority: 'medium', dueDate: null, tags: [], notes: '',
    position: { x: 440, y: 130 }, subtasks: [],
  };
  const third = {
    id: uid('n'), title: 'Готовый результат',
    description: 'Экспортируйте план в JSON — он содержит структуру задач и сводку summary_markdown для нейросетей.',
    status: 'todo', priority: 'low', dueDate: null, tags: [], notes: '',
    position: { x: 800, y: 90 }, subtasks: [],
  };
  state.nodes = [first, second, third];
  state.edges = [
    { id: uid('e'), from: first.id, to: second.id, type: 'sequence', label: '' },
    { id: uid('e'), from: second.id, to: third.id, type: 'sequence', label: '' },
  ];
}

async function init() {
  bindEvents();
  const result = await window.planApi.load();
  if (result && result.ok && result.exists && result.text) {
    try {
      state = normalizeState(JSON.parse(result.text));
      setSaveStatus('Данные загружены');
    } catch (error) {
      setSaveStatus('Ошибка файла данных', true);
      setStatus(`Не удалось прочитать сохранённый план: ${error.message}`);
      seedDemo();
    }
  } else if (result && result.ok) {
    seedDemo();
    setSaveStatus('Новый план');
  } else {
    seedDemo();
    setSaveStatus('Ошибка загрузки', true);
    if (result && result.error) setStatus(result.error);
  }
  renderAll();
  if (freshSeed) {
    freshSeed = false;
    // Окно в момент загрузки ещё может быть минимального размера — ждём раскладку.
    setTimeout(fitView, 400);
  }
  history = [snapshot()];
  historyIndex = 0;
  updateHistoryButtons();
  doSave();
}

init();
