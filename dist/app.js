// 增项许可对照页面：数据流（量测说明 → 补量 → 批准 → 开修）全部交给 state.js，
// 本文件只把状态渲染到固定位置的对照表上，保证首份说明到达前后版面不变。
//
// 版面约定（避免页尾确认入口随说明到达而移动）：
// - 三张对照卡（原合同 / 量测说明 / 许可明细）在首份说明到达前就以最终高度占位；
// - 操作条固定在对照表下方，不追加在动态内容之后；
// - 底部汇总条用固定网格，数值由 “—” 变为数字时不改变行高。

import {
  CAP,
  UNIT_PRICE,
  createState,
  receiveMeasurement,
  receiveSupplement,
  approveF1,
  applyF2,
  startWork,
  derive,
} from '/state.js';

const STORAGE_KEY = 'addition:east-bedroom:v1';

const $ = (id) => document.getElementById(id);
const money = (n) => `${n.toLocaleString('zh-CN')} 元`;
const areaText = (n) => `${n} 平方米`;

let state = createState();

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 演练环境允许存储不可用 */
  }
}

function restore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw);
    state = Object.assign(createState(), saved);
    state.work = Object.assign(createState().work, saved.work);
    return true;
  } catch {
    return false;
  }
}

function noteText() {
  if (!state.note.received) return '等待首份说明';
  return state.supplement.received ? '首份 + 补量' : '首份已到';
}

function render() {
  const d = derive(state);

  $('note-status').textContent = noteText();
  $('note-workface').textContent = state.note.received ? '东卧室 · 基层（F1 / F2 同一工作面）' : '待说明';
  $('note-first').textContent = state.note.received
    ? `${state.note.id} · ${areaText(state.note.area)}（首份量测）`
    : '等待远端量测说明（约 0.7 秒）';
  $('note-supp').textContent = state.supplement.received
    ? 'F1 重复量测 2 平方米（同面不重复计量）；F2 4 平方米'
    : '尚未到达';
  $('note-total').textContent = state.note.received
    ? areaText(state.measuredArea)
    : '—';

  const f1 = state.approved.F1;
  $('permit-f1').textContent = f1 ? `已批准 · ${areaText(f1.area)} · ${money(f1.amount)}` : '待批准';
  $('permit-f1').className = f1 ? 'ok' : 'pending';

  const f2 = state.approved.F2;
  $('permit-f2').textContent = f2
    ? `已批准 · ${areaText(f2.area)} · ${money(f2.amount)}`
    : state.supplement.received
      ? '待授权'
      : '补量未到';
  $('permit-f2').className = f2 ? 'ok' : 'pending';

  $('permit-area').textContent = areaText(d.approvedArea);
  $('permit-spent').textContent = money(state.spent);
  $('permit-remaining').textContent = money(d.remaining);

  $('t-area').textContent = state.note.received ? areaText(state.measuredArea) : '—';
  $('t-approved').textContent = areaText(d.approvedArea);
  $('t-spent').textContent = money(state.spent);
  $('t-remaining').textContent = money(d.remaining);

  $('approve').textContent = f1 ? 'F1 已批准（同号重试）' : '批准 F1（2 平方米 / 400 元）';
  $('more').textContent = state.supplement.received ? '补量已入账' : '收补量';
  $('approve2').textContent = f2 ? 'F2 已批准' : '申请批准 F2 整段';

  // 操作按钮始终可用：越权/越序操作都以明确提示拒绝，
  // 而不是让入口消失或不可点（页尾确认入口保持同一位置）。

  renderWork();
}

function renderWork() {
  const rows = [];
  if (state.note.received) {
    rows.push(`F1 · ${state.approved.F1 ? '已授权' : '待授权'} · ${state.work.F1 ? '已开修' : '未开修'}`);
  }
  if (state.supplement.received) {
    rows.push(`F2 · ${state.approved.F2 ? '已授权' : '待授权'} · ${state.work.F2 ? '已开修' : '未开修'}`);
  }
  if (!rows.length) rows.push('尚无工作面登记');
  $('work-status').replaceChildren(
    ...rows.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
  $('work-entries').replaceChildren(
    ...state.work.entries.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
}

function say(message, tone = '') {
  const out = $('result');
  out.textContent = message;
  out.dataset.tone = tone;
}

function afterResult(result, okTone = 'ok', badTone = 'bad') {
  say(result.message, result.ok ? okTone : badTone);
  render();
  persist();
}

$('approve').addEventListener('click', () => {
  if (!state.note.received) {
    say('量测说明尚未到达：暂不能批准 F1，对照表保持稳定。', 'bad');
    return;
  }
  const result = approveF1(state);
  afterResult(result);
});

$('more').addEventListener('click', async () => {
  if (!state.note.received) {
    say('首份量测说明尚未到达：暂不能收补量，对照表保持稳定。', 'bad');
    return;
  }
  if (state.supplement.received) {
    say('补量已在账，不重复计入。');
    return;
  }
  try {
    const rows = await fetch('/supplement.json', { cache: 'no-store' }).then((r) => r.json());
    const result = receiveSupplement(state, rows);
    afterResult(result);
    say(result.message, 'ok');
  } catch {
    say('补量读取失败，请稍后重试；现有许可不变。', 'bad');
  }
});

$('approve2').addEventListener('click', () => {
  if (!state.supplement.received) {
    say('F2 补量尚未到达：暂不能申请批准，原合同与现有许可不变。', 'bad');
    return;
  }
  const before = JSON.stringify({ approved: state.approved, spent: state.spent });
  const result = applyF2(state);
  if (result.blocked) {
    // 等待补量到达时的申请也应被拦住，并明确说明现有许可不变。
    const unchanged = before === JSON.stringify({ approved: state.approved, spent: state.spent });
    say(`${result.message}${unchanged ? '' : '（状态异常）'}`, 'bad');
    render();
    return;
  }
  afterResult(result);
});

$('start').addEventListener('click', () => {
  const result = startWork(state, 'F1');
  afterResult(result);
});

$('start2').addEventListener('click', () => {
  const result = startWork(state, 'F2');
  afterResult(result);
});

// 首份量测说明：冷开时唯一会改变内容的异步事件。
// 页面结构在到达前已按最终高度占位，因此该事件不引发可见布局偏移。
async function loadMeasurement() {
  try {
    const data = await fetch('/measurement.json', { cache: 'no-store' }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    const result = receiveMeasurement(state, data);
    if (!result.changed) return;
    render();
    persist();
    say('首份说明已到：F1 2 平方米，可批准。', 'ok');
    document.documentElement.dataset.noteReady = '1';
  } catch {
    say('首份量测说明读取失败，请刷新重试；现有对照不变。', 'bad');
    document.documentElement.dataset.noteReady = 'error';
  }
}

function boot() {
  const url = new URL(location.href);
  if (url.searchParams.get('reset') === '1') {
    localStorage.removeItem(STORAGE_KEY);
    url.searchParams.delete('reset');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    say('演练已重置。');
  }
  const restored = restore();
  render();
  if (restored && state.note.received) {
    say('已从本机恢复增项许可对照。');
    document.documentElement.dataset.noteReady = '1';
  } else {
    say('等待首份量测说明……');
    loadMeasurement();
  }
}

window.__addition = {
  get state() {
    return structuredClone(state);
  },
  derive: () => derive(state),
  storageKey: STORAGE_KEY,
};

boot();
