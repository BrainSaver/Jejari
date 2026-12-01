#!/usr/bin/env node
// 실제 KTX 시간표(국토교통부 TAGO 열차정보 API)를 받아 Oracle에 넣을 SQL을 만든다.
//
//   node tools/load-tago-schedule.js            오늘 ~ 2개월 뒤 같은 날 (코레일 "2개월 전부터 예매")
//   node tools/load-tago-schedule.js --days 3   오늘 ~ 3일 뒤 (시험용)
//
// 결과: build/tago/schedule.sql (MERGE라 다시 돌려도 같음), 원본 응답은 build/tago/raw/에 캐시
//
// 매일 받는 건 사실상 하루 치다. 이미 받은 날짜는 캐시(build/tago/raw)에서 읽고 API를 부르지 않으므로,
// 평소엔 새로 열린 맨 끝 날짜만 API를 부른다. API는 정확히 "오늘 + 2개월"까지만 시간표를 준다(2026-12-01 확인:
// 2/1은 56편, 2/2부터 0편). 그래서 빈 응답은 캐시하지 않는다 — 아직 안 풀린 날을 빈 날로 굳히지 않게.
// API가 연결을 자주 끊어서 한 날짜가 실패해도 나머지는 넣고, 실패한 날은 캐시가 없으니 다음 실행이 다시 받는다.
// 실패한 날짜 수는 마지막 줄 "FAILED_DATES n"으로 알린다 (deploy/tago-refresh.sh가 읽음).
// 넣기: docker exec -i jejari-oracle-1 bash -c 'sqlplus -s / as sysdba' < build/tago/schedule.sql
//
// 서비스키: 환경변수 DATA_GO_KR_KEY_DEC 또는 DATA_GO_KR_KEY, 없으면 .env의 그 줄만 읽는다. 키는 출력하지 않는다.
//   이름이 둘인 이유: 요즘 포털은 64자 키 하나만 주므로 팀은 DATA_GO_KR_KEY 로 모으는 중이다
//   (tools/fetch-train-api.js 와 같은 키). 옛 이름 _DEC 도 계속 받아 기존 .env를 깨뜨리지 않는다.
// API: https://www.data.go.kr/data/15098552/openapi.do (출/도착지기반열차정보 조회)
//
// 넣는 범위 (기존 시드·관리자 화면과 겹치지 않게)
//   train      train_id = 10000 + 열차번호, train_no는 시드와 같은 5자리('00103'), train_kind 'KTX'(운임표와 같게), 좌석 배치는 열차 1을 복사
//              시드(train_id < 10000)에 같은 열차 번호가 있으면 그 편은 넣지 않는다 (시드가 이미 매일 운행을 깔아 둠).
//              예전에 넣어 둔 같은 편의 운행은 예약·대기·좌석 행이 없으면 지운다 (검색에 같은 열차가 두 번 나오던 것)
//              운행이 하나도 안 남은 그 열차는 좌석·객차와 함께 지운다
//   train_run  run_id = 400000 + 연중일 × 1000 + 열차번호 (시드 1001~9003, 관리자 1,000,000~ 와 안 겹침)
//              상태는 SQL에서 계산: 오픈 시각(2개월 전 07:00)이 지났으면 ON_SALE, 아니면 SCHEDULED
//              (새벽에 받은 맨 끝 날짜는 SCHEDULED → 07:00에 SaleOpenScheduler가 ON_SALE로). 판매 마감 = 출발 시각
//   train_stop 서울·광명·대전·동대구·부산 중 실제로 서는 역만. stop_order는 진행 방향 노선 순서 (건너뛴 역은 빈 번호)
// 서울 출발 → 부산 도착(하행), 부산 출발 → 서울 도착(상행) KTX만 넣는다.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'tago');
const RAW = path.join(OUT, 'raw');
const BASE = 'https://apis.data.go.kr/1613000/TrainInfo';

// 노선 순서(하행). id = 우리 station_id(코레일 7자리), tago = TAGO 역 ID
const STATIONS = [
  { id: '3900023', tago: 'NAT010000', name: '서울' },
  { id: '3900883', tago: 'NATH10219', name: '광명' },
  { id: '3900073', tago: 'NAT011668', name: '대전' },
  { id: '3900096', tago: 'NAT013271', name: '동대구' },
  { id: '3900114', tago: 'NAT014445', name: '부산' },
];
const TEMPLATE_TRAIN = 1; // 좌석 배치를 복사할 시드 열차
const trainNo = (no) => String(no).padStart(5, '0'); // 시드와 같은 표기 ('00103')

function serviceKey() {
  if (process.env.DATA_GO_KR_KEY_DEC) return process.env.DATA_GO_KR_KEY_DEC.trim();
  if (process.env.DATA_GO_KR_KEY) return process.env.DATA_GO_KR_KEY.trim();
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    const text = fs.readFileSync(envFile, 'utf8');
    const m = text.match(/^DATA_GO_KR_KEY_DEC\s*=\s*"?([^"\r\n]+)"?/m)
           || text.match(/^DATA_GO_KR_KEY\s*=\s*"?([^"\r\n]+)"?/m);
    if (m) return m[1].trim();
  }
  throw new Error('DATA_GO_KR_KEY가 없습니다 (환경변수 또는 .env)');
}

const KEY = serviceKey();
const redact = (s) => String(s).split(KEY).join('***').split(encodeURIComponent(KEY)).join('***');

async function trains(dep, arr, ymd) {
  const cache = path.join(RAW, `${ymd}-${dep.tago}-${arr.tago}.json`);
  let body;
  if (fs.existsSync(cache)) {
    body = JSON.parse(fs.readFileSync(cache, 'utf8'));
  } else {
    const q = new URLSearchParams({
      serviceKey: KEY, _type: 'json', numOfRows: '500', pageNo: '1',
      depPlaceId: dep.tago, arrPlaceId: arr.tago, depPlandTime: ymd,
    });
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetch(`${BASE}/GetStrtpntAlocFndTrainInfo?${q}`);
        break;
      } catch (e) {
        if (attempt >= 5) throw new Error(redact(e.message));
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    const text = await res.text();
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`${dep.name}→${arr.name} ${ymd}: HTTP ${res.status} ${redact(text).slice(0, 200)}`);
    }
    const code = body?.response?.header?.resultCode;
    if (code !== '00') {
      throw new Error(`${dep.name}→${arr.name} ${ymd}: ${redact(JSON.stringify(body)).slice(0, 300)}`);
    }
    // 빈 응답은 캐시하지 않는다: 아직 API에 안 풀린 날짜(오늘 + 2개월 직후)를 빈 날로 굳히지 않게
    if (Number(body?.response?.body?.totalCount ?? 0) > 0) fs.writeFileSync(cache, JSON.stringify(body));
  }
  let items = body?.response?.body?.items?.item ?? [];
  if (!Array.isArray(items)) items = [items];
  return items.filter((it) => String(it.traingradename).startsWith('KTX'));
}

const ts = (s) => `TIMESTAMP '${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}'`;
const ymdOf = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const dayOfYear = (ymd) => {
  const d = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
  return Math.round((d - Date.UTC(+ymd.slice(0, 4), 0, 1)) / 86400000) + 1;
};
const plusMin = (s, m) => {
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12) + m));
  return d.toISOString().replace(/[-T:]/g, '').slice(0, 14);
};
/** Oracle ADD_MONTHS와 같은 규칙 (UTC 자정 Date): 말일이면 말일, 없는 날은 그 달 말일 */
const addMonths = (d, n) => {
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n, day = d.getUTCDate();
  const lastOf = (yy, mm) => new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  const isLast = day === lastOf(y, d.getUTCMonth());
  const target = lastOf(y, m);
  return new Date(Date.UTC(y, m, isLast ? target : Math.min(day, target)));
};

/** 한 방향 하루치: 열차번호 → { no, stops: [{order, id, arr, dep}] } */
async function dayDirection(ymd, route) {
  const origin = route[0];
  const dest = route[route.length - 1];
  const runs = new Map();
  for (const it of await trains(origin, dest, ymd)) {
    runs.set(it.trainno, {
      no: Number(it.trainno),
      stops: [
        { order: 1, id: origin.id, arr: null, dep: String(it.depplandtime) },
        { order: route.length, id: dest.id, arr: String(it.arrplandtime), dep: null },
      ],
    });
  }
  // 중간역: (출발역 → X)에서 X 도착, (X → 종착역)에서 X 출발
  for (let i = 1; i < route.length - 1; i++) {
    const x = route[i];
    const arrAt = new Map((await trains(origin, x, ymd)).map((it) => [it.trainno, String(it.arrplandtime)]));
    const depAt = new Map((await trains(x, dest, ymd)).map((it) => [it.trainno, String(it.depplandtime)]));
    for (const [no, run] of runs) {
      let a = arrAt.get(no);
      let d = depAt.get(no);
      if (!a && !d) continue; // 이 역은 서지 않음
      if (!a) a = plusMin(d, -1);
      if (!d) d = plusMin(a, 1);
      run.stops.push({ order: i + 1, id: x.id, arr: a, dep: d });
    }
  }
  for (const run of runs.values()) run.stops.sort((p, q) => p.order - q.order);
  return [...runs.values()];
}

async function main() {
  const i = process.argv.indexOf('--days');
  fs.mkdirSync(RAW, { recursive: true });

  // 날짜는 서울 기준. 끝 = 오늘 + 2개월 (Oracle ADD_MONTHS와 같게: 말일이면 말일, 없는 날은 그 달 말일)
  const todaySeoul = new Date(Date.now() + 9 * 3600 * 1000);
  todaySeoul.setUTCHours(0, 0, 0, 0);
  const last = i > 0 ? new Date(todaySeoul.getTime() + Number(process.argv[i + 1]) * 86400000) : addMonths(todaySeoul, 2);
  const dates = [];
  for (let t = todaySeoul.getTime(); t <= last.getTime(); t += 86400000) dates.push(ymdOf(new Date(t)));
  const today = ymdOf(todaySeoul);

  // 지난 날짜 캐시는 지운다 (다시 쓸 일이 없고 쌓이기만 함)
  for (const f of fs.readdirSync(RAW)) if (/^\d{8}-/.test(f) && f.slice(0, 8) < today) fs.rmSync(path.join(RAW, f));
  const failed = [];

  const down = STATIONS;
  const up = [...STATIONS].reverse();
  const trainsSeen = new Map(); // train_id → {no, direction}
  const runRows = [];
  const stopRows = [];
  const skipped = new Set();

  for (const ymd of dates) {
    // 하루 치(상·하행)를 다 받은 뒤에 넣는다. 한쪽만 실패하면 그 날은 통째로 다음 실행에 맡긴다
    let both;
    try {
      both = [];
      for (const [route, direction] of [[down, 'DOWN'], [up, 'UP']]) both.push([direction, await dayDirection(ymd, route)]);
    } catch (e) {
      failed.push(ymd);
      console.log(`${ymd} 받기 실패 (다음 실행에 다시): ${redact(e.message).slice(0, 150)}`);
      continue;
    }
    for (const [direction, runs] of both) {
      for (const r of runs) {
        if (r.no >= 1000) {
          // 9045 같은 4자리는 임시 열차. run_id 규칙(열차번호 3자리)에 안 맞아 건너뛴다
          skipped.add(r.no);
          continue;
        }
        const trainId = 10000 + r.no;
        const prev = trainsSeen.get(trainId);
        if (prev && prev.direction !== direction) throw new Error(`열차 ${r.no}가 상·하행 모두에 나옵니다`);
        trainsSeen.set(trainId, { no: r.no, direction });
        const runId = 400000 + dayOfYear(ymd) * 1000 + r.no;
        const departure = r.stops[0].dep;
        runRows.push({ runId, trainId, ymd, departure });
        for (const s of r.stops) stopRows.push({ runId, trainId, ...s });
      }
      process.stdout.write(`${ymd} ${direction} ${runs.filter((r) => r.no < 1000).length}편\n`);
    }
  }

  const sql = [];
  sql.push('-- 생성: tools/load-tago-schedule.js (TAGO 열차정보). 직접 고치지 말고 다시 생성하세요');
  sql.push(`-- 범위 ${dates[0]} ~ ${dates[dates.length - 1]}, 열차 ${trainsSeen.size}개, 운행 ${runRows.length}건, 정차 ${stopRows.length}건`);
  sql.push('WHENEVER SQLERROR EXIT SQL.SQLCODE ROLLBACK');
  sql.push('SET FEEDBACK OFF');
  sql.push('ALTER SESSION SET CONTAINER = FREEPDB1;');
  sql.push('ALTER SESSION SET CURRENT_SCHEMA = jejari;');
  sql.push('');

  // 시드에 같은 번호의 열차가 있으면 그 편은 시드 몫이다 (같은 열차가 검색에 두 번 나오지 않게)
  const TAGO_IDS = 'BETWEEN 10000 AND 10999';
  const notSeed = (no) =>
    `NOT EXISTS (SELECT 1 FROM train o WHERE o.train_id NOT ${TAGO_IDS} AND LPAD(o.train_no, 5, '0') = '${trainNo(no)}')`;

  // 예전에 넣은 운행 중 시드와 겹치는 편: 아무도 안 쓰면 지운다
  const shadowRuns = `SELECT r.run_id FROM train_run r JOIN train t ON t.train_id = r.train_id
   WHERE t.train_id ${TAGO_IDS}
     AND EXISTS (SELECT 1 FROM train o WHERE o.train_id NOT ${TAGO_IDS} AND LPAD(o.train_no, 5, '0') = LPAD(t.train_no, 5, '0'))
     AND NOT EXISTS (SELECT 1 FROM reservation x WHERE x.run_id = r.run_id)
     AND NOT EXISTS (SELECT 1 FROM waitlist x WHERE x.run_id = r.run_id)
     AND NOT EXISTS (SELECT 1 FROM seat_inventory x WHERE x.run_id = r.run_id)`;
  sql.push(`DELETE FROM train_stop WHERE run_id IN (${shadowRuns});`);
  sql.push(`DELETE FROM train_run WHERE run_id IN (${shadowRuns});`);
  // 운행이 하나도 안 남은 겹친 열차는 좌석·객차와 함께 지운다 (관리자 열차 목록에 옛 표기 '103'으로 남지 않게)
  const shadowTrains = `SELECT t.train_id FROM train t
   WHERE t.train_id ${TAGO_IDS}
     AND EXISTS (SELECT 1 FROM train o WHERE o.train_id NOT ${TAGO_IDS} AND LPAD(o.train_no, 5, '0') = LPAD(t.train_no, 5, '0'))
     AND NOT EXISTS (SELECT 1 FROM train_run r WHERE r.train_id = t.train_id)`;
  sql.push(`DELETE FROM seat WHERE train_id IN (${shadowTrains});`);
  sql.push(`DELETE FROM train_car WHERE train_id IN (${shadowTrains});`);
  sql.push(`DELETE FROM train WHERE train_id IN (${shadowTrains});`);
  sql.push('');

  // 열차 (번호 표기는 시드와 같은 5자리로 맞춘다)
  for (const [trainId, t] of trainsSeen) {
    sql.push(`MERGE INTO train t USING (SELECT ${trainId} AS train_id, '${trainNo(t.no)}' AS train_no, 'KTX' AS train_kind, 1 AS route_id, '${t.direction}' AS direction FROM dual
   WHERE ${notSeed(t.no)}) s
  ON (t.train_id = s.train_id)
  WHEN MATCHED THEN UPDATE SET t.train_no = s.train_no, t.updated_at = SYSTIMESTAMP
  WHEN NOT MATCHED THEN INSERT (train_id, train_no, train_kind, route_id, direction) VALUES (s.train_id, s.train_no, s.train_kind, s.route_id, s.direction);`);
  }
  const ids = [...trainsSeen.keys()].join(',') || 'NULL'; // 받은 날이 하나도 없어도 SQL이 깨지지 않게
  // 객차·좌석: 시드 열차 1의 배치를 그대로 (seat_id = train_id × 100000 + 호차 × 1000 + 순번, 시드와 같은 규칙)
  sql.push(`INSERT INTO train_car (train_id, car_no, car_type_code)
  SELECT t.train_id, c.car_no, c.car_type_code FROM train t CROSS JOIN train_car c
   WHERE t.train_id IN (${ids}) AND c.train_id = ${TEMPLATE_TRAIN}
     AND NOT EXISTS (SELECT 1 FROM train_car x WHERE x.train_id = t.train_id AND x.car_no = c.car_no);`);
  sql.push(`INSERT INTO seat (seat_id, train_id, car_no, seat_no, seat_grade, is_window)
  SELECT t.train_id * 100000 + MOD(s.seat_id, 100000), t.train_id, s.car_no, s.seat_no, s.seat_grade, s.is_window
    FROM train t CROSS JOIN seat s
   WHERE t.train_id IN (${ids}) AND s.train_id = ${TEMPLATE_TRAIN}
     AND NOT EXISTS (SELECT 1 FROM seat x WHERE x.train_id = t.train_id);`);
  sql.push('');

  // 운행: 판매 오픈은 코레일 규칙(2개월 전 07:00), 마감은 출발 시각
  // 우리 열차(train 행이 있는 것)만. 같은 run_id를 다른 열차가 쓰고 있으면 건드리지 않는다 (시드 700000번대와 번호가 겹칠 수 있음)
  // 여러 행을 UNION ALL로 묶어 한 문장에 넣는다 (두 달 치는 운행 수천·정차 수만 건이라 한 줄씩이면 파싱만 수 분)
  const CHUNK = 300;
  const chunks = (rows) => { const out = []; for (let k = 0; k < rows.length; k += CHUNK) out.push(rows.slice(k, k + CHUNK)); return out; };
  const notSeedV = `NOT EXISTS (SELECT 1 FROM train o WHERE o.train_id NOT ${TAGO_IDS} AND LPAD(o.train_no, 5, '0') = LPAD(TO_CHAR(v.train_id - 10000), 5, '0'))`;
  // 상태: 오픈 시각(2개월 전 07:00)이 지났으면 ON_SALE, 아니면 SCHEDULED. 지난 날은 DEPARTED (지금은 오늘부터만 받으므로 안전장치)
  const openAt = `CAST(ADD_MONTHS(v.run_date, -2) AS TIMESTAMP) + INTERVAL '7' HOUR`;
  const statusOf = `CASE WHEN v.run_date < TRUNC(SYSDATE) THEN 'DEPARTED' WHEN ${openAt} <= SYSTIMESTAMP THEN 'ON_SALE' ELSE 'SCHEDULED' END`;
  for (const part of chunks(runRows)) {
    const rows = part.map((r) => `SELECT ${r.runId} AS run_id, ${r.trainId} AS train_id, DATE '${r.ymd.slice(0, 4)}-${r.ymd.slice(4, 6)}-${r.ymd.slice(6, 8)}' AS run_date, ${ts(r.departure)} AS close_at FROM dual`).join('\n    UNION ALL ');
    sql.push(`MERGE INTO train_run t USING (
  SELECT v.run_id, v.train_id, v.run_date, v.close_at, ${openAt} AS open_at, ${statusOf} AS status
    FROM (${rows}) v
   WHERE EXISTS (SELECT 1 FROM train x WHERE x.train_id = v.train_id) AND ${notSeedV}) s
  ON (t.run_id = s.run_id)
  WHEN MATCHED THEN UPDATE SET t.sale_close_at = s.close_at, t.status = CASE WHEN t.status IN ('CLOSED', 'DEPARTED') THEN t.status ELSE s.status END, t.updated_at = SYSTIMESTAMP
    WHERE t.train_id = s.train_id
  WHEN NOT MATCHED THEN INSERT (run_id, train_id, sale_event_id, run_date, sale_open_at, sale_close_at, status)
    VALUES (s.run_id, s.train_id, NULL, s.run_date, s.open_at, s.close_at, s.status);`);
  }
  sql.push('');

  // 정차 시각
  const tsOrNull = (v) => (v ? ts(v) : 'CAST(NULL AS TIMESTAMP)');
  for (const part of chunks(stopRows)) {
    const rows = part.map((x) => `SELECT ${x.runId} AS run_id, ${x.trainId} AS train_id, '${x.id}' AS station_id, ${x.order} AS stop_order, ${tsOrNull(x.arr)} AS a, ${tsOrNull(x.dep)} AS d FROM dual`).join('\n    UNION ALL ');
    sql.push(`MERGE INTO train_stop t USING (
  SELECT v.run_id, v.station_id, v.stop_order, v.a, v.d
    FROM (${rows}) v
   WHERE EXISTS (SELECT 1 FROM train_run x WHERE x.run_id = v.run_id AND x.train_id = v.train_id)) s
  ON (t.run_id = s.run_id AND t.station_id = s.station_id)
  WHEN MATCHED THEN UPDATE SET t.stop_order = s.stop_order, t.arrival_time = s.a, t.departure_time = s.d, t.updated_at = SYSTIMESTAMP
  WHEN NOT MATCHED THEN INSERT (run_id, station_id, stop_order, arrival_time, departure_time) VALUES (s.run_id, s.station_id, s.stop_order, s.a, s.d);`);
  }
  sql.push('');
  sql.push('COMMIT;');
  sql.push(`SELECT 'tago loaded: train ' || (SELECT COUNT(*) FROM train WHERE train_id ${TAGO_IDS})
    || ', run ' || (SELECT COUNT(*) FROM train_run WHERE train_id ${TAGO_IDS})
    || ', stop ' || (SELECT COUNT(*) FROM train_stop s JOIN train_run r ON r.run_id = s.run_id WHERE r.train_id ${TAGO_IDS})
    || ', seed와 겹쳐 남은 운행(예약 있음) ' || (SELECT COUNT(*) FROM train_run r JOIN train t ON t.train_id = r.train_id
         WHERE t.train_id ${TAGO_IDS} AND EXISTS (SELECT 1 FROM train o WHERE o.train_id NOT ${TAGO_IDS} AND LPAD(o.train_no, 5, '0') = LPAD(t.train_no, 5, '0'))) AS result FROM dual;`);
  sql.push('EXIT');

  const file = path.join(OUT, 'schedule.sql');
  fs.writeFileSync(file, sql.join('\n') + '\n');
  if (skipped.size) console.log(`건너뛴 4자리 임시 열차: ${[...skipped].sort((a, b) => a - b).join(', ')}`);
  console.log(`\n열차 ${trainsSeen.size}개, 운행 ${runRows.length}건, 정차 ${stopRows.length}건 → ${path.relative(ROOT, file)}`);
  if (failed.length) console.log(`받기 실패 날짜: ${failed.join(', ')}`);
  console.log(`FAILED_DATES ${failed.length}`);
}

main().catch((e) => {
  console.error(redact(e.message));
  process.exit(1);
});
