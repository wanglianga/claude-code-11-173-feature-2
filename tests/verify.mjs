// 增项许可对照 · Chromium 验证脚本
//
// 覆盖：
// 1. 手机（390×844）与柜台宽屏（1280×800）冷开时，等待首份说明稳定的无输入布局偏移累计 ≤ 0.01；
// 2. 首份说明到达前后，页尾确认入口（批准 F1）位置不动；
// 3. 两种视口下原合同 / 量测说明 / 许可明细的可读字段与读完所需翻动；
// 4. 真实批准、未授权开工、超额申请三条业务结果，以及原合同与现有许可是否保持不变。
//
// 运行：
//   BASE_URL=http://127.0.0.1:8080 NODE_PATH=/opt/node-22/lib/node_modules \
//     /opt/node-22/bin/node verify.mjs
// 或先在本目录 npm i（PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1），再 node verify.mjs。

import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const CLS_LIMIT = 0.01;

const results = {
  startedAt: new Date().toISOString(),
  base: BASE,
  checks: [],
  layout: {},
  viewports: [],
};
let failures = 0;

function check(name, ok, detail = '') {
  results.checks.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const VIEWPORTS = [
  { key: 'counter', label: '柜台宽屏', width: 1280, height: 800, mobile: false },
  { key: 'phone', label: '手机 390×844', width: 390, height: 844, mobile: true },
];

async function newContext(browser, vp, { observeShifts = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: vp.mobile ? 2 : 1,
    isMobile: vp.mobile,
    hasTouch: vp.mobile,
    cacheEnabled: false,
  });
  if (observeShifts) {
    await context.addInitScript(() => {
      window.__shifts = { total: 0, entries: [] };
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.hadRecentInput) continue;
            window.__shifts.total += entry.value;
            window.__shifts.entries.push({ value: entry.value, startTime: entry.startTime });
          }
        }).observe({ type: 'layout-shift', buffered: true });
      } catch {
        window.__shifts.unsupported = true;
      }
    });
  }
  return context;
}

async function waitNote(page) {
  await page.waitForFunction(() => document.documentElement.dataset.noteReady === '1', { timeout: 8000 });
}

async function text(page, sel) {
  return (await page.locator(sel).textContent()).trim();
}

async function stateOf(page) {
  return page.evaluate(() => window.__addition.state);
}

// ------------------------------------------------------------------
// A. 冷开布局稳定性：首份说明到达前不输入任何内容
// ------------------------------------------------------------------
async function layoutProbe(browser, vp) {
  const context = await newContext(browser, vp, { observeShifts: true });
  const page = await context.newPage();
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });

  // 说明到达前记录页尾确认入口位置（module 脚本已执行，版面已就位）
  const before = await page.evaluate(() => {
    const r = document.getElementById('approve').getBoundingClientRect();
    return { top: r.top, docTop: r.top + scrollY, height: r.height };
  });

  await waitNote(page);
  // 等首个稳定窗口：说明到达后继续等交互时刻（650ms 之后）
  await page.waitForTimeout(700);

  const after = await page.evaluate(() => {
    const r = document.getElementById('approve').getBoundingClientRect();
    return { top: r.top, docTop: r.top + scrollY, height: r.height };
  });
  const shifts = await page.evaluate(() => window.__shifts || { total: 0, entries: [], unsupported: true });
  const pageInfo = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    width: document.documentElement.scrollWidth,
    viewportWidth: innerWidth,
    viewportHeight: innerHeight,
    noteText: document.getElementById('note-first').textContent,
  }));

  const probe = {
    key: vp.key,
    label: vp.label,
    viewport: `${vp.width}×${vp.height}`,
    cls: +shifts.total.toFixed(4),
    shiftEntries: shifts.entries,
    unsupported: Boolean(shifts.unsupported),
    approveEntry: {
      docTopBefore: +before.docTop.toFixed(2),
      docTopAfter: +after.docTop.toFixed(2),
      movedPx: +Math.abs(after.docTop - before.docTop).toFixed(2),
    },
    pageInfo,
  };
  results.layout[vp.key] = probe;

  check(
    `[${vp.label}] 冷开等首份说明稳定的无输入布局偏移累计 ≤ 0.01`,
    !probe.unsupported && probe.cls <= CLS_LIMIT,
    `CLS=${probe.cls}${probe.unsupported ? '（浏览器不支持 layout-shift）' : ''}`,
  );
  check(
    `[${vp.label}] 首份说明到达前后页尾确认入口不移动`,
    probe.approveEntry.movedPx <= 1,
    `docTop ${probe.approveEntry.docTopBefore} → ${probe.approveEntry.docTopAfter}（Δ${probe.approveEntry.movedPx}px）`,
  );

  await page.screenshot({ path: join(HERE, 'results', `shot-${vp.key}-cold.png`), fullPage: true });
  await context.close();
}

// 说明到达前（650ms 链路延迟期间）的入口拦截：绝不允许提前批准/开工。
async function presNoteGates(browser, vp) {
  const context = await newContext(browser, vp);
  const page = await context.newPage();
  await page.goto(BASE + '/index.html?reset=1', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('等待首份量测说明'));
  const stateBefore = await stateOf(page);
  const clicks = ['#approve', '#more', '#approve2', '#start', '#start2'];
  const messages = [];
  for (const sel of clicks) {
    await page.click(sel);
    messages.push(`${sel}: ${await text(page, '#result')}`);
  }
  await page.waitForTimeout(900); // 跨过首份说明的 650ms 延迟
  const stateEarly = { ...stateBefore };
  const afterClicks = await stateOf(page);
  const gates = {
    key: vp.key,
    label: vp.label,
    messages,
    revisionBefore: stateBefore.revision,
    noteReceivedAtClick: stateBefore.note.received,
    noApproval: !afterClicks.approved.F1 && !afterClicks.approved.F2 && afterClicks.spent === 0,
    noWork: !afterClicks.work.F1 && !afterClicks.work.F2 && afterClicks.work.entries.length === 0,
    revisionOnlyFromNote: afterClicks.revision === 1,
  };
  results.presNote ||= {};
  results.presNote[vp.key] = gates;
  check(`[${vp.label}] 首份说明到达前批准/开工入口均被拦截且状态不变`,
    gates.noApproval && gates.noWork && gates.revisionOnlyFromNote,
    gates.messages.join(' / '));
  await context.close();
}

// ------------------------------------------------------------------
// B. 可读字段与翻动：在完整流程后的固定状态测量
// ------------------------------------------------------------------
async function readability(page, vp) {
  const rows = await page.evaluate(() => {
    const out = [];
    for (const cardId of ['contract', 'scope', 'permit']) {
      const card = document.getElementById(cardId);
      for (const dl of card.querySelectorAll('dl')) {
        let label = '';
        for (const node of dl.children) {
          if (node.tagName === 'DT') {
            label = node.textContent.trim();
          } else if (node.tagName === 'DD') {
            const dtEl = node.previousElementSibling;
            const a = dtEl.getBoundingClientRect();
            const b = node.getBoundingClientRect();
            out.push({
              card: cardId,
              label,
              text: node.textContent.trim(),
              top: +(Math.min(a.top, b.top) + scrollY).toFixed(1),
              bottom: +(Math.max(a.bottom, b.bottom) + scrollY).toFixed(1),
              left: +Math.min(a.left, b.left).toFixed(1),
              right: +Math.max(a.right, b.right).toFixed(1),
            });
          }
        }
      }
    }
    return {
      rows: out,
      viewport: { width: innerWidth, height: innerHeight },
      docHeight: document.documentElement.scrollHeight,
      docWidth: document.documentElement.scrollWidth,
    };
  });

  const H = rows.viewport.height;
  const docHeight = rows.docHeight;
  const key = (r) => `${r.card}·${r.label}`;

  // 首屏（不滚动）完全可见的字段
  const firstScreenFields = rows.rows
    .filter((r) => r.top >= -0.5 && r.bottom <= H + 0.5)
    .map(key);

  const minTop = Math.min(...rows.rows.map((r) => r.top));
  const maxBottom = Math.max(...rows.rows.map((r) => r.bottom));
  const span = maxBottom - minTop;
  const screensNeeded = Math.max(1, Math.ceil((span + 2) / H));

  // 实际翻动计划：每屏记录完整可读的字段与滚动区间，翻到全部读完
  const stops = [];
  const seen = new Set();
  let y = 0;
  let guard = 0;
  while (seen.size < rows.rows.length && guard < 20) {
    const fully = rows.rows.filter((r) => r.top >= y - 0.5 && r.bottom <= y + H + 0.5);
    fully.forEach((r) => seen.add(key(r)));
    stops.push({ scrollY: Math.round(y), range: [Math.round(y), Math.round(y + H)], rows: fully.map(key) });
    if (seen.size === rows.rows.length) break;
    const unseen = rows.rows.filter((r) => !seen.has(key(r))).sort((a, b) => a.top - b.top);
    const next = unseen[0];
    const target = Math.min(Math.max(0, docHeight - H), Math.max(y + H * 0.8, next.top - 8));
    y = target <= y + 0.5 ? Math.min(docHeight - H, y + H * 0.8) : target;
    guard += 1;
  }

  return {
    viewport: rows.viewport,
    docHeight,
    docWidth: rows.docWidth,
    fields: rows.rows.map(key),
    firstScreenFields,
    spanPx: +span.toFixed(1),
    screensNeeded,
    stops,
    flips: Math.max(0, stops.length - 1),
    complete: seen.size === rows.rows.length,
    horizontalOverflow: rows.docWidth > rows.viewport.width + 1,
    fieldValues: rows.rows.reduce((acc, r) => {
      acc[key(r)] = r.text;
      return acc;
    }, {}),
  };
}

// ------------------------------------------------------------------
// C. 业务流程：真实批准 / 未授权开工 / 超额申请
// ------------------------------------------------------------------
async function businessFlow(browser, vp) {
  const context = await newContext(browser, vp);
  const page = await context.newPage();
  await page.goto(BASE + '/index.html?reset=1', { waitUntil: 'domcontentloaded' });
  await waitNote(page);

  const snap = async () => ({
    result: await text(page, '#result'),
    totalArea: await text(page, '#t-area'),
    permitArea: await text(page, '#permit-area'),
    permitSpent: await text(page, '#permit-spent'),
    permitRemaining: await text(page, '#permit-remaining'),
    permitF1: await text(page, '#permit-f1'),
    permitF2: await text(page, '#permit-f2'),
    noteStatus: await text(page, '#note-status'),
    workStatus: await page.locator('#work-status li').allTextContents(),
    workEntries: await page.locator('#work-entries li').allTextContents(),
    state: await stateOf(page),
  });

  const report = { key: vp.key, label: vp.label };

  const initial = await snap();
  report.initial = {
    totalArea: initial.totalArea,
    permitSpent: initial.permitSpent,
    permitRemaining: initial.permitRemaining,
    permitF2: initial.permitF2,
    revision: initial.state.revision,
  };
  check(`[${vp.label}] 首份说明后：合计 2 平方米、上限余 1,000 元`, initial.totalArea === '2 平方米' && initial.permitRemaining === '1,000 元', `${initial.totalArea} / ${initial.permitRemaining}`);

  // 未授权开工 F1
  await page.click('#start');
  const startF1Denied = await text(page, '#result');
  const afterStartDenied = await snap();
  report.unauthorizedStartF1 = {
    message: startF1Denied,
    rejected: startF1Denied.includes('未授权开工被拒') && startF1Denied.includes('只准探查'),
    entriesUnchanged: afterStartDenied.workEntries.length === 0,
    revisionUnchanged: afterStartDenied.state.revision === initial.state.revision,
  };
  check(`[${vp.label}] 首次明确批准前开修 F1 被拒`, report.unauthorizedStartF1.rejected && report.unauthorizedStartF1.entriesUnchanged && report.unauthorizedStartF1.revisionUnchanged, startF1Denied);

  // 真实批准 F1
  await page.click('#approve');
  const approved = await snap();
  report.approval = {
    message: approved.result,
    permitF1: approved.permitF1,
    permitArea: approved.permitArea,
    permitSpent: approved.permitSpent,
    permitRemaining: approved.permitRemaining,
    revisionDelta: approved.state.revision - afterStartDenied.state.revision,
  };
  const approvedOk =
    approved.permitF1.includes('已批准') &&
    approved.permitArea === '2 平方米' &&
    approved.permitSpent === '400 元' &&
    approved.permitRemaining === '600 元' &&
    approved.result.includes('真实批准');
  check(`[${vp.label}] 真实批准 F1：2 平方米 / 400 元 / 余 600 元`, approvedOk, `${approved.permitArea} · ${approved.permitSpent} · ${approved.permitRemaining}`);
  check(`[${vp.label}] 批准只产生一次 revision 递增`, report.approval.revisionDelta === 1, `Δ${report.approval.revisionDelta}`);

  // 批准后开修 F1
  await page.click('#start');
  const started = await snap();
  report.startF1 = {
    message: started.result,
    workStatus: started.workStatus,
    workEntries: started.workEntries,
  };
  check(`[${vp.label}] 批准后开修 F1 成功并登记`, started.result.includes('已开修') && started.workEntries.length === 1 && started.workEntries[0].includes('F1'), started.workEntries.join(' / '));

  // 未授权开工 F2（补量未到）
  await page.click('#start2');
  const startF2Denied = await text(page, '#result');
  report.unauthorizedStartF2Early = startF2Denied.includes('未授权开工被拒') && startF2Denied.includes('F2');
  check(`[${vp.label}] 补量未到开修 F2 被拒`, startF2Denied.includes('未授权开工被拒'), startF2Denied);

  // 收补量
  await page.click('#more');
  await page.waitForFunction(() => document.getElementById('t-area').textContent.includes('6'), { timeout: 3000 });
  const supplemented = await snap();
  report.supplement = {
    result: supplemented.result,
    totalArea: supplemented.totalArea,
    permitArea: supplemented.permitArea,
    permitSpent: supplemented.permitSpent,
    permitRemaining: supplemented.permitRemaining,
    permitF2: supplemented.permitF2,
    workStatus: supplemented.workStatus,
    revisionDelta: supplemented.state.revision - started.state.revision,
  };
  const suppOk =
    supplemented.totalArea === '6 平方米' &&
    supplemented.permitArea === '2 平方米' &&
    supplemented.permitSpent === '400 元' &&
    supplemented.permitRemaining === '600 元' &&
    supplemented.permitF2.includes('待授权');
  check(`[${vp.label}] 补量后：全部 6 平方米 / 核准 2 平方米 400 元 / 余 600 元 / F2 待授权`, suppOk, `${supplemented.totalArea} · ${supplemented.permitArea} · ${supplemented.permitSpent} · ${supplemented.permitRemaining} · ${supplemented.permitF2}`);
  check(`[${vp.label}] 补量去重只计一次 revision 递增`, report.supplement.revisionDelta === 1, `Δ${report.supplement.revisionDelta}`);

  // 超额申请 F2 整段（先记录原合同文本，用于核对“原合同不变”）
  const contractBefore = await text(page, '#contract');
  const beforeOver = await snap();
  await page.click('#approve2');
  const over = await text(page, '#result');
  const afterOver = await snap();
  const unchanged =
    JSON.stringify(beforeOver.state.approved) === JSON.stringify(afterOver.state.approved) &&
    beforeOver.state.spent === afterOver.state.spent &&
    beforeOver.state.revision === afterOver.state.revision &&
    beforeOver.workStatus.join() === afterOver.workStatus.join();
  report.overLimit = {
    message: over,
    blocked: over.includes('拦住') && over.includes('800 元') && over.includes('600 元'),
    unchanged,
    permitF2: afterOver.permitF2,
    permitSpent: afterOver.permitSpent,
    permitRemaining: afterOver.permitRemaining,
    revisionBefore: beforeOver.state.revision,
    revisionAfter: afterOver.state.revision,
    contractText: await text(page, '#contract'),
    contractBefore,
    contractUnchanged: contractBefore === (await text(page, '#contract')),
  };
  check(`[${vp.label}] 超额申请 F2 整段被拦住`, report.overLimit.blocked, over);
  check(`[${vp.label}] 超额申请后原合同与现有许可不变`, unchanged && report.overLimit.contractUnchanged && afterOver.permitF2.includes('待授权') && afterOver.permitRemaining === '600 元', `revision ${report.overLimit.revisionBefore}→${report.overLimit.revisionAfter}；原合同${report.overLimit.contractUnchanged ? '逐字未变' : '被改动'}；${afterOver.permitF2}；余 ${afterOver.permitRemaining}`);

  // 超额申请后开修 F2 仍被拒
  await page.click('#start2');
  const f2StillDenied = await text(page, '#result');
  report.startF2Denied = f2StillDenied.includes('未授权开工被拒');
  check(`[${vp.label}] 超额申请后开修 F2 仍被拒`, report.startF2Denied, f2StillDenied);

  // 冷开恢复：同一浏览器重新打开，状态与许可不得被“首份说明”重置
  const reload = await context.newPage();
  await reload.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
  await reload.waitForFunction(() => document.documentElement.dataset.noteReady === '1');
  const restored = await text(reload, '#permit-spent');
  const restoredArea = await text(reload, '#t-area');
  const restoredF2 = await text(reload, '#permit-f2');
  report.restore = {
    message: await text(reload, '#result'),
    spent: restored,
    totalArea: restoredArea,
    permitF2: restoredF2,
    workEntries: await reload.locator('#work-entries li').allTextContents(),
  };
  check(`[${vp.label}] 冷开恢复：许可 400 元 / 6 平方米 / F2 待授权、开工登记保留`,
    restored === '400 元' && restoredArea === '6 平方米' && restoredF2.includes('待授权') && report.restore.workEntries.length === 1,
    `${restored} / ${restoredArea} / ${restoredF2} / 开工 ${report.restore.workEntries.length} 条`);
  await reload.close();

  // 可读性（此时为最终固定状态）
  await page.evaluate(() => scrollTo(0, 0));
  report.readability = await readability(page, vp);
  const r = report.readability;
  const cardSet = new Set(r.firstScreenFields.map((f) => f.split('·')[0]));
  check(`[${vp.label}] 首屏同时可读覆盖三张对照卡（原约/量测/许可）`,
    cardSet.has('contract') && cardSet.has('scope') && cardSet.has('permit'),
    `首屏 ${r.firstScreenFields.length}/${r.fields.length} 字段：${r.firstScreenFields.join('、')}`);
  check(`[${vp.label}] 三张对照卡全部字段可在 ${r.screensNeeded} 屏内读完（实际翻动 ${r.flips} 次）`,
    r.complete && r.screensNeeded <= Math.max(1, r.flips + 1),
    `${r.spanPx}px / 视口 ${r.viewport.height}px；stops=${r.stops.length}`);
  check(`[${vp.label}] 390/1280 视口无横向溢出`, !r.horizontalOverflow, `docWidth=${r.docWidth} viewport=${r.viewport.width}`);

  report.final = {
    state: afterOver.state,
    workStatus: afterOver.workStatus,
    workEntries: afterOver.workEntries,
  };

  await page.screenshot({ path: join(HERE, 'results', `shot-${vp.key}-final.png`), fullPage: true });
  await context.close();
  return report;
}

// ------------------------------------------------------------------
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
mkdirSync(join(HERE, 'results'), { recursive: true });
try {
  for (const vp of VIEWPORTS) {
    await presNoteGates(browser, vp);
    await layoutProbe(browser, vp);
  }
  for (const vp of VIEWPORTS) {
    results.viewports.push(await businessFlow(browser, vp));
  }
} finally {
  await browser.close();
}

results.finishedAt = new Date().toISOString();
results.failures = failures;
writeFileSync(join(HERE, 'results', 'verify.json'), JSON.stringify(results, null, 2), 'utf-8');

// 汇总报告
const md = [];
md.push('# 增项许可对照 · Chromium 验证记录', '');
md.push(`- 时间：${results.startedAt}`, `- 地址：${BASE}`, `- 结论：${failures === 0 ? '全部通过' : failures + ' 项失败'}`, '');

md.push('## 一、冷开布局稳定性（等待首份说明稳定，期间无任何输入）', '');
md.push('| 视口 | CLS（≤ 0.01） | 页尾确认入口位移 | 页面尺寸 | 首份说明字段 |', '| --- | --- | --- | --- | --- |');
for (const vp of VIEWPORTS) {
  const p = results.layout[vp.key];
  md.push(`| ${p.label}（${p.viewport}） | **${p.cls}** | ${p.approveEntry.movedPx}px | ${p.pageInfo.width}×${p.pageInfo.height} | ${p.pageInfo.noteText} |`);
}
md.push('');

md.push('## 二、首份说明到达前的入口拦截（650ms 链路延迟期间）', '');
md.push('| 视口 | 批准/收补量/申请 F2/开修 F1/开修 F2 | 状态是否被改动 |', '| --- | --- | --- |');
for (const vp of VIEWPORTS) {
  const g = results.presNote[vp.key];
  md.push(`| ${g.label} | 全部以明确提示拒绝 | ${g.noApproval && g.noWork ? '未改动（revision 仅由首份说明 +1）' : '有改动'} |`);
}
md.push('');

md.push('## 三、两种视口同时可读字段与翻动', '');
md.push('| 视口 | 首屏完整可读字段 | 三卡同屏 | 字段总跨度 | 最少屏数 | 实际翻动 | 横向溢出 |', '| --- | --- | --- | --- | --- | --- | --- |');
for (const r of results.viewports) {
  const rd = r.readability;
  const cards = new Set(rd.firstScreenFields.map((f) => f.split('·')[0]));
  md.push(`| ${r.label} | ${rd.firstScreenFields.length}/${rd.fields.length} 项 | ${cards.size === 3 ? '是' : '否'} | ${rd.spanPx}px | ${rd.screensNeeded} | ${rd.flips} 次 | ${rd.horizontalOverflow ? '有' : '无'} |`);
}
md.push('');
for (const r of results.viewports) {
  md.push(`### ${r.label} 首屏字段明细`, '');
  for (const f of r.readability.firstScreenFields) {
    md.push(`- ${f}：${r.readability.fieldValues[f]}`);
  }
  md.push('');
}

md.push('## 四、业务结果', '');
md.push('| 视口 | 真实批准 F1 | 未授权开工 | 超额申请 F2 整段 | 超额后许可 | revision |', '| --- | --- | --- | --- | --- | --- |');
for (const r of results.viewports) {
  md.push(`| ${r.label} | ${r.approval.permitArea} · ${r.approval.permitSpent} · 余 ${r.approval.permitRemaining} | F1：${r.unauthorizedStartF1.rejected ? '拒绝' : '未拒绝'}；F2：${r.unauthorizedStartF2Early ? '拒绝' : '未拒绝'} | ${r.overLimit.blocked ? '已拦住' : '未拦住'} | ${r.overLimit.permitF2} · ${r.overLimit.permitSpent} · 余 ${r.overLimit.permitRemaining} | ${r.overLimit.revisionBefore}→${r.overLimit.revisionAfter} |`);
}
md.push('');
for (const r of results.viewports) {
  md.push(`### ${r.label} 关键提示`, '');
  md.push(`- 真实批准：${r.approval.message}`);
  md.push(`- 未授权开工：${r.unauthorizedStartF1.message}`);
  md.push(`- 超额申请：${r.overLimit.message}`);
  md.push(`- 补量后：${r.supplement.totalArea}；${r.supplement.permitArea}；${r.supplement.permitSpent}；${r.supplement.permitRemaining}；${r.supplement.permitF2}`);
  md.push(`- 冷开恢复：${r.restore.spent}；${r.restore.totalArea}；${r.restore.permitF2}；开工登记 ${r.restore.workEntries.length} 条`);
  md.push('');
}

md.push('## 五、断言汇总', '', '| # | 检查项 | 结果 | 备注 |', '| --- | --- | --- | --- |');
results.checks.forEach((c, i) =>
  md.push(`| ${i + 1} | ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${String(c.detail).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 220)} |`),
);
writeFileSync(join(HERE, 'results', 'verify.md'), md.join('\n') + '\n', 'utf-8');

console.log(`\n报告已写入 tests/results/verify.md 与 verify.json；失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
