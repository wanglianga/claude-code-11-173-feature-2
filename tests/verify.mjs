// Chromium 验证脚本：冷开字节预算、请求统计、交接全流程竞态与幂等演练。
// 运行：NODE_PATH 指向全局 playwright，或先 npm i（PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1）。
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const KIB = 1024;
const BUDGET = 48 * KIB;
const results = { startedAt: new Date().toISOString(), base: BASE, checks: [], coldStarts: [] };
let failures = 0;

function check(name, ok, detail = '') {
  results.checks.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function resourceMetrics(page) {
  return page.evaluate(() =>
    performance.getEntriesByType('resource')
      .concat(performance.getEntriesByType('navigation').filter((e) => e.name.startsWith('http')))
      .map((e) => ({ name: e.name.replace(location.origin, ''), transferSize: e.transferSize, decodedBodySize: e.decodedBodySize }))
      .filter((e, i, arr) => arr.findIndex((x) => x.name === e.name) === i)
  );
}

function sum(entries) {
  return entries.reduce((acc, e) => acc + e.transferSize, 0);
}

async function waitRoom(page, label) {
  await page.waitForFunction((t) => document.getElementById('room').textContent.startsWith(t), label, { timeout: 5000 });
  return page.locator('#room').textContent();
}

async function newContext(browser) {
  return browser.newContext({ cacheEnabled: false }); // 真冷开：禁用 HTTP 缓存，模拟首次打开
}

async function coldStartProbe(browser, entry, role) {
  const context = await newContext(browser);
  const page = await context.newPage();
  const seen = [];
  page.on('response', (r) => seen.push(new URL(r.url()).pathname));

  await page.goto(BASE + entry, { waitUntil: 'domcontentloaded' });
  const eastLine = await waitRoom(page, '东卧室');
  const phase1 = await resourceMetrics(page);
  const phase1Bytes = sum(phase1);

  await page.click('[data-room=west]');
  const westLine = await waitRoom(page, '西卧室');
  const afterWest = await resourceMetrics(page);
  const westAdd = afterWest.filter((e) => !phase1.some((p) => p.name === e.name));

  await page.click('[data-room=east]');
  await waitRoom(page, '东卧室');
  const afterBack = await resourceMetrics(page);
  const backAdd = afterBack.filter((e) => !afterWest.some((p) => p.name === e.name));

  await page.click('#history');
  await page.waitForFunction(() => document.getElementById('archive').dataset.loaded === '1');
  const afterArchive = await resourceMetrics(page);
  const archiveAdd = afterArchive.filter((e) => !afterBack.some((p) => p.name === e.name));

  const probe = {
    role,
    entry,
    phase1_onlyEast: {
      requests: phase1.length,
      transferBytes: phase1Bytes,
      transferKiB: +(phase1Bytes / KIB).toFixed(2),
      within48KiB: phase1Bytes <= BUDGET,
      resources: phase1,
      roomResult: eastLine,
    },
    phase2_switchWest: {
      addedRequests: westAdd.length,
      addedBytes: sum(westAdd),
      resources: westAdd,
      roomResult: westLine,
    },
    phase3_backToEast: { addedRequests: backAdd.length, addedBytes: sum(backAdd), resources: backAdd },
    phase4_openArchive: { addedRequests: archiveAdd.length, addedBytes: sum(archiveAdd), resources: archiveAdd },
    allResponseOrder: seen,
  };
  results.coldStarts.push(probe);

  check(`[${role}] 冷开首份房间资料稳定前总量 ≤ 48 KiB`, phase1Bytes <= BUDGET,
    `${phase1Bytes} B (${(phase1Bytes / KIB).toFixed(2)} KiB)`);
  check(`[${role}] 冷开只请求东卧室资料，未预取 west/archive`,
    !phase1.some((e) => e.name.includes('west.json') || e.name.includes('archive.json')),
    phase1.map((e) => e.name).join(', '));
  check(`[${role}] 切到西卧室只新增 west.json 一个请求`, westAdd.length === 1 && westAdd[0].name === '/west.json',
    JSON.stringify(westAdd.map((e) => e.name)));
  check(`[${role}] 回切东卧室零新增请求（内存缓存命中）`, backAdd.length === 0, JSON.stringify(backAdd.map((e) => e.name)));
  check(`[${role}] 详细归档仅在点击后下载`, archiveAdd.length === 1 && archiveAdd[0].name === '/archive.json',
    JSON.stringify(archiveAdd.map((e) => `${e.name} ${e.transferSize}B`)));
  check(`[${role}] 两间房均查到真实资料`, eastLine.includes('E17') && westLine.includes('W08'),
    `east=${eastLine} | west=${westLine}`);
  await context.close();
}

async function text(page, sel) {
  return (await page.locator(sel).textContent()).trim();
}

async function drill(browser) {
  const context = await newContext(browser);
  // 同一上下文两个页面：同源共享 localStorage 与 BroadcastChannel，模拟业主手机与工长页面
  const resetPage = await context.newPage();
  await resetPage.goto(BASE + '/index.html?reset=1');
  await resetPage.close();

  const owner = await context.newPage();
  const foreman = await context.newPage();
  await owner.goto(BASE + '/index.html');
  await foreman.goto(BASE + '/foreman.html');
  await waitRoom(owner, '东卧室');
  await waitRoom(foreman, '东卧室');

  // 0. 角色分权：两个入口互无对方操作
  check('业主入口无工长操作（登记清理/刷新/入场）',
    await owner.locator('#clean,#refresh,#enter').count() === 0);
  check('工长入口无业主确认按钮', await foreman.locator('#submit').count() === 0);
  await owner.screenshot({ path: join(HERE, 'results', 'shot-owner-initial.png'), fullPage: true });
  await foreman.screenshot({ path: join(HERE, 'results', 'shot-foreman-initial.png'), fullPage: true });

  // 1. 初始事实
  check('初始：东卧室工长占用', (await text(owner, '#f-occupant')).includes('工组使用'));
  check('初始：工长授权有效', (await text(foreman, '#f-auth')).includes('授权有效'));
  await foreman.click('[data-room=west]');
  check('初始：西卧室为住户使用（不受工长占用影响）', (await waitRoom(foreman, '西卧室')).includes('住户使用'));
  await foreman.click('[data-room=east]');
  await waitRoom(foreman, '东卧室');

  // 2. 清理前拒绝返用
  await owner.click('#submit');
  const reject1 = await text(owner, '#result');
  check('清理事实未送达时业主确认被拒绝', reject1.includes('拒绝') && reject1.includes('清理事实'), reject1);
  check('拒绝后占用仍为工组、授权仍有效、无收讫',
    (await text(owner, '#f-occupant')).includes('工组使用') &&
    (await text(owner, '#f-auth')).includes('授权有效') &&
    (await text(owner, '#f-receipt')) === '尚无收讫');

  // 3. 工长登记清理，业主视角即时收到事实
  await foreman.click('#clean');
  await owner.waitForFunction(() => document.getElementById('f-cleaning').textContent.includes('业主已收到'), { timeout: 3000 });
  check('登记清理后业主即时收到本次清理事实', (await text(owner, '#f-cleaning')).includes('HJ-E17'));
  const revBefore = await text(foreman, '#f-revision');

  // 4. 旧刷新晚到：先发起刷新（650ms 链路），业主在回包到达前确认返用
  await foreman.click('#refresh');
  await owner.waitForTimeout(80); // 刷新请求已在途
  await owner.click('#submit');
  await foreman.waitForFunction(() => document.getElementById('result').textContent.includes('过期'), { timeout: 5000 });
  const staleMsg = await text(foreman, '#result');
  check('返用后才到的旧刷新被判过期并丢弃', staleMsg.includes('过期') && staleMsg.includes('丢弃'), staleMsg);

  // 5. 两个视角核对占用、授权、收讫
  const occO = await text(owner, '#f-occupant');
  const occF = await text(foreman, '#f-occupant');
  const authF = await text(foreman, '#f-auth');
  const authO = await text(owner, '#f-auth');
  check('确认后东卧室转住户使用（双视角一致）', occO.includes('住户使用') && occF.includes('住户使用'), `${occO} | ${occF}`);
  check('原工长授权即时结束且为终态（双视角一致）', authF.includes('授权已结束') && authO.includes('授权已结束'), `${authO} | ${authF}`);
  const receiptText = await text(owner, '#f-receipt');
  check('确认时生成唯一收讫 R-HJ-E17', receiptText.startsWith('R-HJ-E17'), receiptText);
  check('收讫台账仅 1 条', await owner.locator('#receipts li').count() === 1);
  const revAfter = await text(foreman, '#f-revision');
  check('事实链推动 revision 递增', Number(revAfter) > Number(revBefore), `${revBefore} -> ${revAfter}`);

  // 6. 远程快照 available=true 也不能复活授权/改变占用
  const planText = await text(foreman, '#plan');
  check('远程计划 available=true 仅展示，未复活授权', planText.includes('available=true') && planText.includes('不改变占用与授权'), planText.replace(/\s+/g, ' ').slice(0, 160));

  // 7. 原工长再次申请入场 -> 拒绝
  await foreman.click('#enter');
  const enterMsg = await text(foreman, '#result');
  check('原工长再次申请入场被拒绝', enterMsg.includes('拒绝入场') && enterMsg.includes('授权'), enterMsg);

  // 8. 同号重试 -> 同一张收讫，不新增、不改 revision
  await owner.click('#submit');
  const retryMsg = await text(owner, '#result');
  check('同号重试返回同一张收讫', retryMsg.includes('同号重试') && retryMsg.includes('R-HJ-E17'), retryMsg);
  check('重试后台账仍仅 1 条', await owner.locator('#receipts li').count() === 1);
  check('重试不产生新 revision', (await text(owner, '#f-revision')) === revAfter);

  // 9. 西卧室与客厅状态始终为住户使用
  await owner.click('[data-room=west]');
  const westFinal = await waitRoom(owner, '西卧室');
  check('演练后西卧室仍为住户使用', westFinal.includes('住户使用'), westFinal);
  await owner.click('[data-room=living]');
  const livingLine = await waitRoom(owner, '客厅');
  check('客厅始终为住户使用', livingLine.includes('住户使用'), livingLine);
  await owner.click('[data-room=east]');
  const eastFinal = await waitRoom(owner, '东卧室');
  check('演练后东卧室保持住户使用', eastFinal.includes('住户使用'), eastFinal);

  // 10. 工长页面再次刷新（即时回包）也不能改写终态
  await foreman.click('#refresh');
  await foreman.waitForFunction(() => !document.getElementById('result').textContent.includes('链路'), { timeout: 5000 });
  check('返用后的任何刷新都保持授权终态', (await text(foreman, '#f-auth')).includes('授权已结束'));
  await foreman.click('#enter');
  check('终态下再次申请入场仍拒绝', (await text(foreman, '#result')).includes('拒绝入场'));

  // 11. 新文档冷开（同浏览器、无内存状态）：终态须从 localStorage 恢复，不能回到可入场
  const cold = await context.newPage();
  await cold.goto(BASE + '/foreman.html');
  await cold.waitForFunction(() => document.getElementById('f-auth').textContent.includes('授权已结束'));
  check('冷开恢复：授权保持终态', (await text(cold, '#f-auth')).includes('授权已结束'));
  check('冷开恢复：东卧室仍为住户使用', (await text(cold, '#f-occupant')).includes('住户使用'));
  check('冷开恢复：同一张收讫仍在', (await text(cold, '#f-receipt')).startsWith('R-HJ-E17'));
  await cold.locator('[data-room=west]').click();
  const coldWest = await waitRoom(cold, '西卧室');
  check('冷开恢复：西卧室仍为住户使用', coldWest.includes('住户使用'), coldWest);
  await cold.click('#enter');
  check('冷开恢复后申请入场仍拒绝', (await text(cold, '#result')).includes('拒绝入场'));
  await cold.close();

  await owner.screenshot({ path: join(HERE, 'results', 'shot-owner-final.png'), fullPage: true });
  await foreman.screenshot({ path: join(HERE, 'results', 'shot-foreman-final.png'), fullPage: true });

  await context.close();
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  await coldStartProbe(browser, '/index.html', '业主');
  await coldStartProbe(browser, '/foreman.html', '工长');
  await drill(browser);
} finally {
  await browser.close();
}

results.finishedAt = new Date().toISOString();
results.failures = failures;
mkdirSync(join(HERE, 'results'), { recursive: true });
writeFileSync(join(HERE, 'results', 'verify.json'), JSON.stringify(results, null, 2), 'utf-8');

const md = [];
md.push('# Chromium 浏览器验证记录', '');
md.push(`- 时间：${results.startedAt}`, `- 地址：${BASE}`, `- 结论：${failures === 0 ? '全部通过' : failures + ' 项失败'}`, '');
md.push('## 一、冷开请求与字节统计（禁缓存真冷开，transferSize 为实际网络字节）', '');
for (const p of results.coldStarts) {
  const a = p.phase1_onlyEast, b = p.phase2_switchWest, c = p.phase3_backToEast, d = p.phase4_openArchive;
  md.push(`### ${p.role}入口（${p.entry}）`, '');
  md.push('| 阶段 | 请求数 | 字节 | 房间结果 |', '| --- | --- | --- | --- |');
  md.push(`| 首次只看东卧室（首份资料稳定前） | ${a.requests} | ${a.transferBytes} B（${a.transferKiB} KiB，预算 48 KiB） | ${a.roomResult} |`);
  md.push(`| 继续切换西卧室新增 | ${b.addedRequests} | ${b.addedBytes} B | ${b.roomResult} |`);
  md.push(`| 回切东卧室新增 | ${c.addedRequests} | ${c.addedBytes} B | 命中内存缓存，零请求 |`);
  md.push(`| 点击后才下载详细归档 | ${d.addedRequests} | ${d.addedBytes} B | archive.json 懒加载 |`, '');
  md.push('首阶段请求明细：', '');
  for (const r of a.resources) md.push(`- \`${r.name}\` — ${r.transferSize} B`);
  md.push('');
}
md.push('## 二、交接演练断言', '', '| # | 检查项 | 结果 | 备注 |', '| --- | --- | --- | --- |');
results.checks.forEach((c, i) => md.push(`| ${i + 1} | ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${String(c.detail).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 200)} |`));
writeFileSync(join(HERE, 'results', 'verify.md'), md.join('\n') + '\n', 'utf-8');

console.log(`\n报告已写入 tests/results/verify.md 与 verify.json；失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
