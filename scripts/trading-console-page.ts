const modes = { paper: '모의 운용', supervised: '제한적 실전', unattended: '무인 실전' };
const supervision = {
  connected: '연결됨',
  disconnected: '연결 끊김',
  expired: '만료',
  unknown: '미확인',
  not_required: '대상 아님',
};

export type ConsoleStatus = {
  mode: keyof typeof modes;
  accountLabel: string;
  strategyVersion: string;
  strategyApproved: boolean;
  supervision: keyof typeof supervision;
  restrictions: string[];
  liveOrders: false;
};

const styles = `
  * { box-sizing: border-box }
  body { background: #f3f6f7; color: #132c34; margin: 0; font: 1rem/1.55 system-ui, sans-serif;
    word-break: keep-all; overflow-wrap: anywhere; letter-spacing: -.02em }
  main { max-width: 40rem; margin: auto; padding: 1rem clamp(1rem, 5vw, 2rem) 3rem }
  header, .brand, .row { display: flex; align-items: center; justify-content: space-between; gap: .6rem; flex-wrap: wrap }
  header { margin-bottom: 1rem; min-height: 3rem }
  .brand { font-size: 1.18rem; font-weight: 750; letter-spacing: -.045em }
  .hero { color: white; background: radial-gradient(circle at 93% 0%, #17685f, transparent 55%), #102f3b;
    border-radius: 1.35rem; padding: 1.5rem }
  .hero p { color: #b8f1df; font-size: .9rem; font-weight: 600 }
  h1, h2, p, dl, dd { margin: 0 }
  h1 { font-size: clamp(1.7rem, 7vw, 2.15rem); letter-spacing: -.05em }
  h2 { font-size: 1.1rem }
  .flag { display: inline-flex; align-items: center; gap: .45rem; border: 1px solid #ffffff40;
    border-radius: 2rem; padding: .25rem .7rem; font-size: .88rem; margin-top: .9rem }
  .flag::before { content: ''; border-radius: 50%; background: #ffda8d; width: .5rem; height: .5rem }
  section { padding: 1.3rem; margin-top: 1rem; background: white; border-radius: 1.15rem;
    box-shadow: 0 2px 8px #12313708; border: 1px solid #dee7e9 }
  dl .row { padding: .9rem 0; border-bottom: 1px solid #e6ecee }
  dl .row:last-child { padding-bottom: 0; border: 0 }
  dt, .note { color: #516771 }
  dd { margin-left: auto; text-align: right; font-weight: 650 }
  ul { padding-left: 1.2rem; margin: .65rem 0 0 }
  li::marker { color: #b86400 }
  li + li { margin-top: .5rem }
  .note { margin-top: .6rem; font-size: .92rem }
  .warning { color: #973d08; font-weight: 650 }
  input, button, a { font: inherit; min-height: 2.85rem; border-radius: .75rem }
  input, button { display: block; width: 100%; padding: .7rem 1rem }
  input { margin: .5rem 0 1rem; border: 1px solid #93a8b0 }
  button { cursor: pointer; border: 0; font-weight: 650; color: white; background: #00685c }
  button:hover { background: #00544b }
  header button { background: transparent; color: #36565d; padding: .5rem }
  header button:hover { background: #e3ebec }
  a { display: inline-flex; align-items: center; color: #00685c; font-weight: 650; text-underline-offset: .23rem }
  :focus-visible { outline: 3px solid #1773ba; outline-offset: 3px }
`;

function page(content: string, signedIn = true) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>운용 현황 · Stock Scout</title><style>${styles}</style></head>
<body><main>
<header><div class="brand">
<svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32">
<rect width="32" height="32" rx="10" fill="#00685c"/>
<path d="m7 21 7-8 4 4 7-8" fill="none" stroke="#bbffe6" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>Stock Scout</div>
${signedIn ? '<form method="post" action="/logout"><button>로그아웃</button></form>' : ''}</header>
${content}</main></body></html>`;
}

export function loginPage(failed = false) {
  return page(
    `<div class="hero"><p>개인용 콘솔</p><h1>운용 현황 로그인</h1></div>
  <section><form method="post" action="/session">
  <label>접속 암호<input type="password" name="password" autocomplete="current-password" required></label>
  ${failed ? '<p class="warning" role="alert">접속 암호를 다시 확인하세요.</p>' : ''}
  <button>로그인</button></form><p class="note">로그인 후 15분 동안 조회할 수 있습니다.</p></section>`,
    false,
  );
}

export function deniedPage(reason: 'account_not_approved' | 'status_unknown') {
  const unapproved = reason === 'account_not_approved';
  return page(`<div class="hero"><p>조회 제한</p><h1>${unapproved ? '계좌 미승인' : '상태 미확인'}</h1></div>
    <section>${unapproved ? '승인된 계좌만 조회할 수 있습니다.' : '운용 상태를 불러오지 못했습니다.'}
    <a href="/">다시 확인</a></section>`);
}

function escapeText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function statusPage(status: ConsoleStatus) {
  const { mode, accountLabel, strategyVersion, strategyApproved, restrictions } = status;
  return page(`<div class="hero"><p>현재 운용 단계</p>
    <h1>${modes[mode]}</h1><span class="flag">실주문 꺼짐</span></div>
    <section><div class="row"><h2>운용 현황</h2><a href="/">새로고침</a></div>
    <dl>
      <div class="row"><dt>대상 계좌</dt><dd>${escapeText(accountLabel)}</dd></div>
      <div class="row"><dt>전략 버전</dt><dd>${escapeText(strategyVersion.trim()) || '미확인'}</dd></div>
      <div class="row"><dt>전략 승인</dt><dd>${strategyApproved ? '승인됨' : '<span class="warning">미승인</span>'}</dd></div>
      <div class="row"><dt>감독 연결</dt><dd>${supervision[status.supervision]}</dd></div>
    </dl></section>
    <section><h2>현재 제한</h2>${
      restrictions.length
        ? `<ul>${restrictions.map((item) => `<li>${escapeText(item)}</li>`).join('')}</ul>`
        : '<p class="note">추가 제한 없음</p>'
    }</section>`);
}
