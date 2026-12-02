/**
 * ============================================================
 *  오사카 여행 대시보드(osaka-trip.html) ↔ Google Sheets 동기화
 * ============================================================
 *  · 앱에서 추가·보류·완료·삭제한 내용을 이 스크립트가 시트에 기록합니다.
 *  · 기록 위치: 아래 CONFIG.STATE_SHEET (기본 "UI_장소관리") 새 시트
 *    → 기존 "여행일정" 탭의 서식·타임라인은 절대 건드리지 않습니다.
 *  · doGet  : 앱이 상태를 읽어갈 때 (JSON / JSONP 모두 지원)
 *  · doPost : 앱이 변경을 보낼 때
 *
 *  [ 설치 ]
 *   1. 구글 시트 → 확장 프로그램 → Apps Script
 *   2. 기본 코드를 모두 지우고 이 파일 내용을 전부 붙여넣기 → 저장
 *   3. 배포 → 새 배포 → 유형 "웹 앱"
 *        · 실행 계정 : 나
 *        · 액세스     : 모든 사용자
 *      → 배포 → 웹앱 URL(…/exec) 복사
 *   4. 앱(osaka-trip.html) → ⚙️ 설정 → Apps Script 웹앱 URL에 붙여넣기 → 저장
 *   5. 코드를 수정했다면 배포 관리 → 수정 → 새 버전으로 다시 배포
 *
 *  ※ 시트를 여럿이 함께 쓰므로 동시 요청은 LockService로 한 줄씩 처리합니다.
 * ============================================================
 */

var CONFIG = {
  // 여행 일정 스프레드시트 ID (시트 주소의 /d/.../edit 사이 값)
  SPREADSHEET_ID: '16aD75zZt9DTYOxvaeLjtOkxgqf2S0MHk1VQZ1Scz0gA',

  // 앱에서 쓴 내용을 쌓아 둘 시트 (없으면 자동 생성)
  STATE_SHEET: 'UI_장소관리',

  // 원본 타임라인 시트 (읽기 전용 확인용, 절대 수정하지 않음)
  AGENDA_SHEET: '여행일정',

  // 선택: 앱의 "공유 토큰"과 같은 값을 넣으면 그 토큰 없이는 거부합니다.
  // 비워 두면 토큰 검사 없이 동작합니다.
  TOKEN: '',

  VERSION: '1.0.0'
};

var HEADERS = [
  'itemId', 'kind', 'status', 'day', 'time', 'title',
  'category', 'memo', 'lat', 'lng', 'who', 'updatedAt', 'createdAt'
];
var STATUSES = ['active', 'done', 'hold', 'deleted'];
var MAX_ACTIONS = 50;

/* ============================================================
 *  GET — 앱이 상태를 읽어감 (mode=state | mode=ping)
 * ============================================================ */
function doGet(e) {
  var p = (e && e.parameter) || {};
  var cb = callback_(p.callback);
  try {
    if (!authorized_(p.token)) throw new Error('unauthorized');
    if (p.mode === 'ping') {
      var ss0 = book_();
      return out_({
        ok: true,
        version: CONFIG.VERSION,
        spreadsheet: ss0.getName(),
        sheets: ss0.getSheets().map(function (s) { return s.getName(); })
      }, cb);
    }
    return out_({
      ok: true,
      version: CONFIG.VERSION,
      updatedAt: new Date().toISOString(),
      rows: readState_()
    }, cb);
  } catch (err) {
    return out_({ ok: false, error: errMsg_(err) }, cb);
  }
}

/* ============================================================
 *  POST — 앱이 변경을 보냄
 *  body: { token, who, actions:[ { action, itemId, kind, status, day,
 *           time, title, category, memo, lat, lng, updatedAt } ] }
 * ============================================================ */
function doPost(e) {
  var lock = LockService.getScriptLock();
  var res;
  try {
    lock.waitLock(15000);
    var body = parseBody_(e);
    if (!authorized_(body.token)) throw new Error('unauthorized');

    var actions = body.actions;
    if (!Array.isArray(actions)) actions = [body];
    if (!actions.length) throw new Error('no actions');
    if (actions.length > MAX_ACTIONS) throw new Error('too many actions (max ' + MAX_ACTIONS + ')');

    for (var i = 0; i < actions.length; i++) {
      if (!actions[i].who && body.who) actions[i].who = clean_(body.who, 60);
    }

    var results = [];
    for (var j = 0; j < actions.length; j++) {
      results.push(applyAction_(actions[j]));
    }
    res = { ok: true, version: CONFIG.VERSION, handled: results.length, results: results };
  } catch (err) {
    res = { ok: false, error: errMsg_(err) };
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
  return out_(res);
}

/* ============================================================
 *  시트 반영
 * ============================================================ */
function applyAction_(a) {
  a = a || {};
  var itemId = clean_(a.itemId, 120);
  if (!itemId) throw new Error('itemId required');

  var sh = stateSheet_();
  var map = indexMap_(sh);
  var rowNum = map[itemId] || 0;
  var prev = rowNum ? readRow_(sh, rowNum) : null;

  var kind = a.kind === 'custom' ? 'custom' : 'override';
  if (prev && prev.kind === 'custom') kind = 'custom'; // 추가한 장소의 상태 변경은 같은 줄 유지

  var status = STATUSES.indexOf(a.status) >= 0
    ? a.status
    : (prev ? prev.status : 'active');

  var rec = {
    itemId: itemId,
    kind: kind,
    status: status,
    day: (a.day === '' || a.day === null || a.day === undefined)
      ? (prev ? prev.day : '')
      : clean_(a.day, 6),
    time: clean_(a.time, 12) || (prev ? prev.time : ''),
    title: clean_(a.title, 300) || (prev ? prev.title : ''),
    category: clean_(a.category, 40) || (prev ? prev.category : ''),
    memo: clean_(a.memo, 1000) || (prev ? prev.memo : ''),
    lat: numOr_(a.lat, prev ? prev.lat : ''),
    lng: numOr_(a.lng, prev ? prev.lng : ''),
    who: clean_(a.who, 60) || (prev ? prev.who : ''),
    updatedAt: clean_(a.updatedAt, 40) || new Date().toISOString(),
    createdAt: prev ? prev.createdAt : new Date().toISOString()
  };

  if (rec.kind === 'custom' && !rec.title) throw new Error('title required for custom place');

  if (rowNum) writeRow_(sh, rowNum, rec);
  else sh.appendRow(toRow_(rec));

  return { itemId: itemId, kind: rec.kind, status: rec.status };
}

function readState_() {
  var sh = stateSheet_();
  var last = sh.getLastRow();
  if (last < 2) return [];
  var values = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var rows = [];
  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    if (!r[0]) continue;
    rows.push({
      itemId: String(r[0]),
      kind: String(r[1] || ''),
      status: String(r[2] || ''),
      day: r[3] === '' ? '' : String(r[3]),
      time: String(r[4] || ''),
      title: String(r[5] || ''),
      category: String(r[6] || ''),
      memo: String(r[7] || ''),
      lat: r[8] === '' ? '' : r[8],
      lng: r[9] === '' ? '' : r[9],
      who: String(r[10] || ''),
      updatedAt: r[11] instanceof Date ? r[11].toISOString() : String(r[11] || ''),
      createdAt: r[12] instanceof Date ? r[12].toISOString() : String(r[12] || '')
    });
  }
  return rows;
}

/* ============================================================
 *  시트 준비
 * ============================================================ */
function book_() {
  return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function stateSheet_() {
  var ss = book_();
  var sh = ss.getSheetByName(CONFIG.STATE_SHEET);
  if (!sh) sh = createStateSheet_(ss);
  ensureHeader_(sh);
  return sh;
}

function createStateSheet_(ss) {
  var sh = ss.insertSheet(CONFIG.STATE_SHEET);
  ensureHeader_(sh);
  try {
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADERS.length)
      .setFontWeight('bold')
      .setBackground('#eef2f7')
      .setVerticalAlignment('middle');
    sh.setColumnWidth(1, 210);
    sh.setColumnWidth(2, 80);
    sh.setColumnWidth(3, 70);
    sh.setColumnWidth(4, 45);
    sh.setColumnWidth(5, 55);
    sh.setColumnWidth(6, 320);
    sh.setColumnWidth(7, 80);
    sh.setColumnWidth(8, 320);
    sh.getRange('L:M').setNumberFormat('@'); // ISO 문자열 그대로 보관
  } catch (e) {}
  return sh;
}

function ensureHeader_(sh) {
  var first = sh.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  var same = true;
  for (var i = 0; i < HEADERS.length; i++) {
    if (String(first[i]) !== HEADERS[i]) { same = false; break; }
  }
  if (!same) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  }
}

function indexMap_(sh) {
  var map = {};
  var last = sh.getLastRow();
  if (last < 2) return map;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i][0] || '');
    if (id) map[id] = i + 2;
  }
  return map;
}

function readRow_(sh, rowNum) {
  var v = sh.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
  return {
    itemId: String(v[0] || ''), kind: String(v[1] || ''), status: String(v[2] || ''),
    day: v[3] === '' ? '' : String(v[3]), time: String(v[4] || ''),
    title: String(v[5] || ''), category: String(v[6] || ''), memo: String(v[7] || ''),
    lat: v[8], lng: v[9], who: String(v[10] || ''),
    updatedAt: String(v[11] || ''), createdAt: String(v[12] || '')
  };
}

function writeRow_(sh, rowNum, rec) {
  sh.getRange(rowNum, 1, 1, HEADERS.length).setValues([toRow_(rec)]);
}

function toRow_(rec) {
  return [
    rec.itemId, rec.kind, rec.status, rec.day, rec.time, rec.title,
    rec.category, rec.memo, rec.lat, rec.lng, rec.who, rec.updatedAt, rec.createdAt
  ];
}

/* ============================================================
 *  유틸
 * ============================================================ */
function out_(obj, cb) {
  var body = JSON.stringify(obj);
  if (cb) {
    return ContentService.createTextOutput(cb + '(' + body + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body)
    .setMimeType(ContentService.MimeType.JSON);
}

function callback_(name) {
  name = String(name || '');
  return /^[A-Za-z_$][A-Za-z0-9_$.]{0,60}$/.test(name) ? name : '';
}

function authorized_(token) {
  if (!CONFIG.TOKEN) return true;
  return String(token || '') === String(CONFIG.TOKEN);
}

function parseBody_(e) {
  var raw = (e && e.postData && e.postData.contents) || '';
  if (raw) {
    var t = String(raw).replace(/^\uFEFF/, '').trim();
    if (t.charAt(0) === '{' || t.charAt(0) === '[') {
      try { return JSON.parse(t); } catch (err) {}
    }
    // form-urlencoded 로 들어온 경우
    var q = {};
    t.split('&').forEach(function (pair) {
      var i = pair.indexOf('=');
      if (i > 0) {
        q[decodeURIComponent(pair.slice(0, i))] =
          decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
      }
    });
    if (q.payload) { try { return JSON.parse(q.payload); } catch (err2) {} }
    if (q.actions) { try { return { token: q.token, who: q.who, actions: JSON.parse(q.actions) }; } catch (err3) {} }
    if (q.itemId) return q;
  }
  if (e && e.parameter) return e.parameter;
  return {};
}

function clean_(v, max) {
  if (v === null || v === undefined) return '';
  var s = String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  if (max && s.length > max) s = s.slice(0, max);
  return s;
}

function numOr_(v, fallback) {
  if (v === '' || v === null || v === undefined) return fallback === undefined ? '' : fallback;
  var n = Number(v);
  if (!isFinite(n)) return fallback === undefined ? '' : fallback;
  return n;
}

function errMsg_(err) {
  return String((err && err.message) || err || 'error');
}

/* ============================================================
 *  시트 메뉴 (편의 기능)
 * ============================================================ */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('🗺️ 여행 앱')
      .addItem('상태 시트 준비/확인', 'setupStateSheet')
      .addItem('연결 상태 보기', 'showHealth')
      .addToUi();
  } catch (e) {}
}

function setupStateSheet() {
  var sh = stateSheet_();
  SpreadsheetApp.getUi().alert(
    '준비 완료',
    '시트 "' + sh.getName() + '" 에 앱의 추가·보류·완료·삭제 기록이 쌓입니다.\n' +
    '"' + CONFIG.AGENDA_SHEET + '" 탭은 수정하지 않습니다.',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

function showHealth() {
  var ss = book_();
  var names = ss.getSheets().map(function (s) { return s.getName(); });
  SpreadsheetApp.getUi().alert(
    '연결 상태',
    '스크립트 버전: ' + CONFIG.VERSION + '\n' +
    '스프레드시트: ' + ss.getName() + '\n' +
    '시트: ' + names.join(', ') + '\n' +
    '기록 줄 수: ' + Math.max(0, stateSheet_().getLastRow() - 1) + '\n' +
    '웹앱 배포: 배포 → 관리 → 배포에서 URL(…/exec) 확인',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}
