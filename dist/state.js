// 增项许可对照的权威状态机（纯数据，不触碰 DOM）。
//
// 不变量：
// 1. 原合同只含表面作业；东卧室基层永远不属于原合同，须另行报批。
// 2. 探查单只准探查：F1/F2 未获明确批准前，任何“开修”都必须被拒绝。
// 3. 授权上限 1,000 元、单价 200 元/平方米；批准金额不得把累计超出上限。
// 4. 同一工作面的重复量测（补量里的 F1）不重复计量：合计面积为去重后的 6 平方米。
// 5. 超额申请（F2 整段 800 元 > 余限 600 元）不改变原合同与现有许可，revision 不变。
// 6. 每笔真实事实（首份量测到达、补量到达、批准、开修）只让 revision +1；幂等重试不增加。

export const CAP = 1000;
export const UNIT_PRICE = 200;

const F1_AREA = 2;

export function createState() {
  return {
    revision: 0,
    note: { received: false, id: null, area: 0, text: '' },
    supplement: { received: false, f1Repeat: null, f2: null },
    measuredArea: 0,
    approved: { F1: null, F2: null },
    spent: 0,
    work: { F1: false, F2: false, entries: [] },
  };
}

export function receiveMeasurement(state, data) {
  if (state.note.received) {
    return { changed: false, message: '首份量测说明已在账，不重复计入。' };
  }
  state.note = {
    received: true,
    id: data.id,
    area: Number(data.area),
    text: String(data.note || ''),
  };
  state.measuredArea = state.note.area;
  state.revision += 1;
  return { changed: true, message: '首份量测说明已到达。' };
}

export function receiveSupplement(state, rows) {
  if (state.supplement.received) {
    return { changed: false, message: '补量已在账，不重复计入。' };
  }
  if (!state.note.received) {
    return { changed: false, message: '请等待首份量测说明到达后再收补量。' };
  }

  const f1Repeat = rows.find((row) => row.id === 'F1') || null;
  const f2 = rows.find((row) => row.id === 'F2') || null;
  state.supplement = { received: true, f1Repeat, f2 };

  // 补量中的 F1 是对同一工作面的重复量测，不能把 2 平方米再加一次。
  const repeatArea = f1Repeat ? Number(f1Repeat.area) : 0;
  const byWorkface = new Map();
  byWorkface.set('F1', Math.max(state.note.area, repeatArea));
  if (f2) byWorkface.set('F2', Number(f2.area));
  state.measuredArea = [...byWorkface.values()].reduce((sum, area) => sum + area, 0);

  state.revision += 1;
  return { changed: true, message: '补量已到达：F1 重复量测不重复计量。' };
}

export function approveF1(state) {
  if (!state.note.received) {
    return { ok: false, message: '量测说明尚未到达：暂不能批准 F1，版面保持稳定。' };
  }
  if (state.approved.F1) {
    return { ok: true, idempotent: true, message: 'F1 已批准（同号重试，许可不变）。' };
  }

  const area = state.note.area || F1_AREA;
  const amount = area * UNIT_PRICE;
  if (state.spent + amount > CAP) {
    return { ok: false, message: `F1 申请超出上限：${amount} 元 > 余限 ${CAP - state.spent} 元。` };
  }

  state.approved.F1 = { area, amount };
  state.spent += amount;
  state.revision += 1;
  return { ok: true, message: `真实批准：F1 ${area} 平方米 · ${amount} 元；上限余 ${CAP - state.spent} 元。` };
}

export function startWork(state, id) {
  if (!state.approved[id]) {
    return {
      ok: false,
      message:
        id === 'F1'
          ? '未授权开工被拒：F1 尚未明确批准，探查单只准探查。'
          : '未授权开工被拒：F2 待授权，不得开修。',
    };
  }
  if (state.work[id]) {
    return { ok: true, idempotent: true, message: `${id} 已在施工登记中，保持已开修。` };
  }
  state.work[id] = true;
  state.work.entries.push(`${id} · 开修登记`);
  state.revision += 1;
  return { ok: true, message: `${id} 已开修（施工登记已记录）。` };
}

export function applyF2(state) {
  if (!state.supplement.received || !state.supplement.f2) {
    return { ok: false, message: 'F2 补量尚未到达，暂不能申请批准。' };
  }
  if (state.approved.F2) {
    return { ok: true, idempotent: true, message: 'F2 已批准（同号重试，许可不变）。' };
  }
  if (!state.approved.F1) {
    return { ok: false, message: '须先明确批准 F1，才能申请批准 F2 整段。' };
  }

  const area = Number(state.supplement.f2.area);
  const amount = area * UNIT_PRICE;
  const remaining = CAP - state.spent;
  if (amount > remaining) {
    // 拦住且完全不改状态：不写 approved.F2、不改 spent、不增加 revision。
    return {
      ok: false,
      blocked: true,
      message: `超额申请被拦住：F2 整段 ${area} 平方米 × ${UNIT_PRICE} = ${amount} 元 > 余限 ${remaining} 元；原合同与现有许可不变。`,
    };
  }

  state.approved.F2 = { area, amount };
  state.spent += amount;
  state.revision += 1;
  return { ok: true, message: `F2 已批准：${area} 平方米 · ${amount} 元。` };
}

export function derive(state) {
  const remaining = CAP - state.spent;
  const approvedArea =
    (state.approved.F1 ? state.approved.F1.area : 0) + (state.approved.F2 ? state.approved.F2.area : 0);
  const f2Status = !state.supplement.received
    ? '补量未到'
    : state.approved.F2
      ? '已批准'
      : '待授权';
  const noteStatus = !state.note.received ? '等待首份说明' : state.supplement.received ? '含补量' : '首份已到';
  return { remaining, approvedArea, f2Status, noteStatus };
}
