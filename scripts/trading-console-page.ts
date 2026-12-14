import { displayAccountUnits, type reconcileTradingAccount } from './trading-account.ts';

import type { controlStatus } from './trading-control.ts';

import type { supervisionStatus } from './trading-supervision.ts';

import type { unattendedStatus } from './trading-unattended.ts';

const modes = { paper: '모의 운용', supervised: '제한적 실전', unattended: '무인 실전' };
const supervision = {
  connected: '연결됨',
  disconnected: '연결 끊김',
  expired: '만료',
  unknown: '미확인',
  not_required: '대상 아님',
};

export type ConsoleStatus = {
  control?: ReturnType<typeof controlStatus>;
  unattended?: ReturnType<typeof unattendedStatus>;
  limited?: ReturnType<typeof supervisionStatus>;
  account?: ReturnType<typeof reconcileTradingAccount>['summary'];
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
  input[type=checkbox] { display: inline-block; width: 1.3rem; vertical-align: middle; margin: 0 .6rem 0 0 }
  label { display: block }
  button { cursor: pointer; border: 0; font-weight: 650; color: white; background: #00685c }
  button:hover { background: #00544b }
  header button { background: transparent; color: #36565d; padding: .5rem }
  header button:hover { background: #e3ebec }
  a { display: inline-flex; align-items: center; color: #00685c; font-weight: 650; text-underline-offset: .23rem }
  :focus-visible { outline: 3px solid #1773ba; outline-offset: 3px }
`;

export function page(content: string, signedIn = true) {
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

export function escapeText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function accountSection(account: ConsoleStatus['account']) {
  if (!account) return '';
  const reasons: Record<string, string> = {
    live_unverified: '실계좌 검증 전',
    account_mismatch: '계좌 불일치',
    time_mismatch: '자료 기준 시점 불일치',
    missing_cash: '총현금 미확인',
    missing_exchange: '환율 미확인',
    missing_usdPower: '달러 매수 가능 금액 미확인',
    missing_krwPower: '원화 매수 가능 금액 미확인',
    missing_holdings: '보유 내역 미확인',
    missing_stocks: '상장 종목 자료 미확인',
    invalid_lot: '매수 내역 불일치',
    invalid_approval: '매도 승인 내역 불일치',
    invalid_order: '주문과 체결 내역 불일치',
    duplicate_holding: '보유 종목 중복',
    invalid_holding: '보유 수량 또는 평가액 미확인',
    invalid_amount: '금액 또는 수량 미확인',
    invalid_precision: '금액 또는 수량의 소수 자릿수 초과',
    missing_orders: '일반 주문 미확인',
    missing_conditions: '조건 주문 미확인',
    missing_lots: '매수 내역 미확인',
    missing_approvals: '매도 승인 내역 미확인',
    missing_buy_hold: '매수 예약 금액 미확인',
    listing_unknown: '상장 종목 미확인',
    unresolved_condition: '조건 주문 연결 미확인',
    reservation_shortfall: '매수 예약에 필요한 현금 부족',
  };
  const missingLabels = (keys: string[]) =>
    keys.map((key) => reasons[`missing_${key}`]).join(' · ');
  const issues =
    'missing' in account && account.missing
      ? missingLabels(account.missing)
      : reasons[account.blockedReason ?? ''];
  const warning = account.blockedReason
    ? `<p class="warning">전체 매수 보류 · ${issues ?? '계좌 자료 미확인'}</p>`
    : '';
  const heading = `<section><h2>계좌 대사</h2>${warning}`;
  if (!('positions' in account)) return `${heading}</section>`;
  const { approvalMatched, unconfirmed } = account.verification;
  return `${heading}
    <details><summary>실계좌 검증 전 · 합성 근거 점검</summary>
    <p>${approvalMatched ? '조회 승인 근거 일치' : '조회 승인 근거 미확인'}</p>
    <p>출처·기준 시각·완전성 확인 결과</p>
    <p>${unconfirmed.length ? missingLabels(unconfirmed) : '모든 합성 근거 일치'}</p></details>
    <p class="note">합성 자료 · ${escapeText(account.asOf)}</p>
    <dl><div class="row"><dt>원화 순자산</dt><dd>${account.equityKrw}원</dd></div>
    ${account.cash
      .map(
        (c) => `<div class="row"><dt>${c.currency} 총현금 / 매수 가능</dt>
      <dd>${c.total} / ${c.available} (차이 ${c.difference})</dd></div>`,
      )
      .join('')}</dl></section>
    ${account.positions
      .map(
        (p) => `<section><h2>${escapeText(p.listingId)}</h2>
      <dl><div class="row"><dt>보유 / 평가액</dt><dd>${p.quantity}주 / ${p.valueKrw}원</dd></div>
      <div class="row"><dt>자동매수</dt><dd>${p.automatic}주</dd></div>
      <div class="row"><dt>기존·수동 / 승인 잔량</dt><dd>${p.manual}주 / ${p.approvedManual}주</dd></div>
      <div class="row"><dt>귀속 미확인 / 매도 예약</dt><dd>${p.unattributed}주 / ${p.reserved}주</dd></div>
      <div class="row"><dt>자동매도 가능</dt><dd>${p.sellable}주</dd></div></dl></section>`,
      )
      .join('')}
    <section><h2>주문 잔량</h2>${
      account.orders.length
        ? `<ul>${account.orders
            .map(
              (o) =>
                `<li>${escapeText(o.listingId)} · ${o.kind === 'triggered' ? '조건 발동' : o.kind === 'condition' ? '조건 대기' : '일반'} ·
      ${o.side === 'SELL' ? `매도 ${o.remaining}주` : `매수 ${o.remaining} ${o.currency}`}</li>`,
            )
            .join('')}</ul>`
        : '<p>주문 없음</p>'
    }</section>`;
}

const restrictionsKo: Record<string, string> = {
  strategy_stop: '전략 중단 · 승인된 위험 축소 매도만 허용',
  buy_stop: '신규·추가 매수 중지',
  risk_unconfirmed: '위험 자료 대조 필요',
  emergency_stop: '긴급 중지 · 모든 새 주문 차단',
  notification: '긴급 알림 장애 · 승인된 위험 축소 매도만 허용',
  notification_pending: '긴급 알림 전달 확인 대기 · 승인된 위험 축소 매도만 허용',
  control: '제어 불능 · 모든 새 주문 차단',
  transition: '전환 실패 · 모든 새 주문 차단',
  supervision: '감독 무효 · 모든 새 주문 차단',
  records: '필수 기록 불능 · 모든 새 주문 차단',
  reconciliation_required: '계좌 대조 필요',
  broker_confirmation_required: '주문 접수 여부 미확인 · 증권사 확인 필요',
};
const actions = {
  stop: '긴급 중지',
  resume: '해제 승인',
  failure: '장애 발생',
  recovery: '복구 확인',
};

function lossReview(control: NonNullable<ConsoleStatus['control']>, nonce: string) {
  const { stage, reset, reviews } = control;
  const won = (value: string) => `${displayAccountUnits(BigInt(value), 4)}원`;
  return `<section><h2>손실 단계와 재개 승인</h2>
    <p>${stage ? `${stage}% 단계` : '손실 경고 없음'}</p>
    ${
      stage >= 20
        ? `<form method="post" action="/control">
    <input type="hidden" name="nonce" value="${nonce}">
    <input type="hidden" name="revision" value="${control.revision}">
    ${stage === 20 ? '<label><input type="checkbox" name="causeReviewed" value="yes" required>손실 원인 검토 완료</label><label><input type="checkbox" name="validityReviewed" value="yes" required>전략 유효성 검토 완료</label>' : ''}
    ${stage === 30 || reset ? '<label><input type="checkbox" name="revalidated" value="yes" required>전략 재검증 완료</label>' : ''}
    ${
      reset
        ? `<p>새 기준점 ${won(reset.basisKrwE4)}</p><p>낙폭과 원화 손실 한도 ${reset.drawdownPercent.map((percent, i) => `${percent}% / ${won(reset.lossKrwE4[i])}`).join(' · ')}</p>
    <button name="action" value="approve_reset">새 기준점과 두 한도로 재개 승인</button>`
        : '<button name="action" value="approve_loss">기존 기준으로 재개 승인</button>'
    }
    </form>`
        : ''
    }
    <ul>${reviews.map((row) => `<li>${escapeText(row.date)} · ${row.stage}% · ${row.causeReviewed ? '원인 검토 · ' : ''}${row.validityReviewed ? '유효성 검토 · ' : ''}${row.revalidated ? '재검증 · ' : ''}${row.result === 'reset' ? '새 기준 승인' : row.result === 'resumed' ? '재개 승인' : '승인 불가'}</li>`).join('')}</ul>
    </section>`;
}

function orderProgress(control: NonNullable<ConsoleStatus['control']>) {
  const cancellation = {
    accepted: '취소 접수',
    rejected: '취소 거절',
    unknown: '취소 결과 미확인',
  };
  return `<section><h2>주문 대조와 취소</h2><p>${escapeText(control.reconciledAt ?? '대조 필요')}</p>
    <ul>${control.orders
      .map((row) => {
        const { progress, cancellation: request } = row;
        return `<li>${escapeText(row.listingId)} · ${row.side === 'BUY' ? '매수' : '매도'} · ${escapeText(progress?.status ?? row.status)}
        ${request ? ` · ${cancellation[request.status]}` : ''}
        ${progress ? `<p>누적 체결 ${progress.filledQuantity}주 · 예약 ${progress.reservedQuantity !== undefined ? `${progress.reservedQuantity}주` : `${progress.reservedUsdCents}센트`}</p>` : ''}</li>`;
      })
      .join('')}</ul></section>`;
}

function notificationSection(notification: NonNullable<ConsoleStatus['control']>['notification']) {
  if (!notification) return '';
  const deliveries = {
    pending: '전달 시도 대기',
    accepted: '전달 서비스 수락',
    rejected: '전달 서비스 거절',
    unknown: '전달 결과 미확인',
    unapproved: '전송 승인 미확인',
    outage: '공통 알림 채널 장애',
  };
  const reasons = {
    account_fault: '계좌 대조 필요',
    order_fault: '주문 또는 취소 확인 필요',
    risk_changed: '위험 상태 변경',
    control_stopped: '긴급 중지',
    control_resumed: '수동 중지 해제',
    control_fault: '제어 상태 변경',
    channel_outage: '공통 알림 채널 장애',
  };
  return `<section><h2>최근 긴급 알림</h2><p>${escapeText(notification.at)} · ${notification.reasons.map((reason) => reasons[reason]).join(' · ')}</p>
    <p>${deliveries[notification.delivery]} · 사용자 수신 미확인</p></section>`;
}

function supervisionSection(status: ConsoleStatus, nonce: string) {
  const { limited, control } = status;
  if (!limited || !control) return '';
  const usd = (value: string) => `${displayAccountUnits(BigInt(value), 2)} USD`;
  const won = (value: string) => `${displayAccountUnits(BigInt(value), 4)}원`;
  const { risk, approved, eligible } = limited;
  return `<section><h2>제한적 실전 연습 · 합성 자료</h2>
    <p>미국 거래일 ${escapeText(limited.date)} · ${approved ? '활성화 승인됨' : '활성화 보류'}</p>
    <dl>
    <div class="row"><dt>운용 자금</dt><dd>${limited.initialKrw}원</dd></div>
    <div class="row"><dt>위험 기준점</dt><dd>${won(risk.basisKrwE4)}</dd></div>
    <div class="row"><dt>낙폭 / 손실 한도</dt><dd>${risk.drawdownPercent.map((v, i) => `${v}% / ${won(risk.lossKrwE4[i])}`).join(' · ')}</dd></div>
    <div class="row"><dt>연 변동성 경고 기준</dt><dd>${limited.annualVolatilityLimit ?? '미설정'}</dd></div>
    <div class="row"><dt>매도 허용 종목</dt><dd>${limited.sellListingIds.map(escapeText).join(', ') || '없음'}</dd></div>
    <div class="row"><dt>기존·수동 매도 승인</dt><dd>${limited.manual.map((row) => escapeText(`${row.listingId} ${row.quantity}주`)).join(', ') || '없음'}</dd></div>
    <div class="row"><dt>제안 누적 매수 한도</dt><dd>${usd(limited.buyCapUsdCents)}</dd></div>
    <div class="row"><dt>기존 승인 한도</dt><dd>${usd(limited.approvedCapUsdCents)}</dd></div>
    <div class="row"><dt>확정 매수 비용</dt><dd>${usd(limited.spentUsdCents)}</dd></div>
    <div class="row"><dt>미확인·미체결 예약</dt><dd>${usd(limited.reservedUsdCents)}</dd></div>
    <div class="row"><dt>남은 매수 한도</dt><dd>${usd(limited.remainingUsdCents)}</dd></div>
    </dl>
    ${limited.approvedAt ? `<p>최근 승인 ${escapeText(limited.approvedAt)}</p>` : ''}
    ${limited.startedAt ? `<p>최근 감독 시작 ${escapeText(limited.startedAt)}</p>` : ''}
    ${
      !eligible
        ? '<p class="warning">전략 채택과 전환 근거, 계좌 대조와 회차를 확인하세요.</p>'
        : status.supervision === 'connected'
          ? '<p>이 화면을 닫으면 감독이 끝납니다. 최신 한도는 새 탭에서 확인하세요.</p><a href="/" target="_blank" rel="noopener">최신 현황 열기</a>'
          : `<form method="post" action="/supervision">
      <input type="hidden" name="nonce" value="${nonce}">
      <input type="hidden" name="revision" value="${control.revision}">
      <input type="hidden" name="target" value="${limited.target}">
      ${approved ? '<button name="action" value="start">이번 회차 감독 시작</button>' : '<button name="action" value="activate">표시한 범위로 합성 운용 승인</button>'}</form>`
    }
    </section>`;
}

const proofLabels: Record<string, string> = {
  limited: '현재 범위의 제한적 운용 승인',
  sessions: '정상 감독 미국 거래일 20일',
  buy: '전략 매수 체결과 대조',
  sell: '전략 매도 체결과 대조',
  scope: '합성 검증 범위 일치',
  fault: '장애 검사',
  restart: '재시작 검사',
  dedup: '중복 방지 검사',
  phone_stop: '스마트폰 긴급 중지',
  phone_resume: '스마트폰 재개',
  receipt: '지정 수신처 확인',
  checkedAt: '근거 확인 시각',
  blockers: '차단 문제 해소',
};

function unattendedSection(status: ConsoleStatus, nonce: string) {
  const { unattended, control } = status;
  if (!unattended || !control) return '';
  const { approved, dates, missing, target, approvedAt, checkedAt } = unattended;
  return `<section><h2>무인 운용 연습 · 합성 자료</h2>
 <p class="warning">실전 미승인 · 실제 감독 일수, 매수·매도 체결과 대조, 스마트폰 제어와 수신은 확인되지 않았습니다.</p>
 <details><summary>정상 감독 미국 거래일 ${dates.length}일 / 최소 20일</summary>${dates.map(escapeText).join(', ')}</details>
 <ul>${unattended.fills.map((fill) => `<li>${fill.date} · ${fill.side === 'BUY' ? '매수' : '매도'} · ${escapeText(fill.listingId)} ${fill.quantity}주 체결 대조</li>`).join('')}</ul>
 ${unattended.recipient ? `<p>합성 수신처 ${escapeText(unattended.recipient)}</p>` : ''}
 ${checkedAt ? `<p>근거 확인 ${escapeText(checkedAt)}</p>` : ''}
 <p>${approved ? '합성 무인 운용 승인됨' : '별도 승인 필요'}</p>
 ${approvedAt ? `<p>최근 승인 ${escapeText(approvedAt)}</p>` : ''}
 ${
   missing.length
     ? `<p>미충족 조건</p><ul>${missing.map((key) => `<li>${proofLabels[key]}</li>`).join('')}</ul>`
     : !approved && !status.restrictions.length
       ? `<form method="post" action="/unattended">
 <input type="hidden" name="nonce" value="${nonce}">
 <input type="hidden" name="revision" value="${control.revision}">
 <input type="hidden" name="target" value="${target}">
 <button name="action" value="approve_unattended">위 한도와 매도 범위로 합성 무인 운용 승인</button></form>`
       : ''
 }
 </section>`;
}

function supervise(token: string) {
  return `<script nonce="${token}">
    async function pulse() {
      try {
        const response = await fetch('/supervision/pulse', {
          method: 'POST', body: new URLSearchParams({ pulse: '${token}' }),
          signal: AbortSignal.timeout(3000), redirect: 'error'
        });
        if (response.status === 204) {
          setTimeout(pulse, 1000);
          return;
        }
      } catch {}
      location.replace('/');
    }
    pulse();
  </script>`;
}

export function statusPage(status: ConsoleStatus, withReports = false, nonce = '', pulse?: string) {
  const { mode, accountLabel, strategyVersion, strategyApproved } = status;
  const restrictions = [
    ...status.restrictions,
    ...(status.control?.reasons ?? []).map((reason) => restrictionsKo[reason]),
  ];
  return page(`<div class="hero"><p>현재 운용 단계</p>
    <h1>${modes[mode]}</h1><span class="flag">실주문 꺼짐</span></div>
    ${
      status.control
        ? `<section><form method="post" action="/control">
    <input type="hidden" name="nonce" value="${nonce}">
    <input type="hidden" name="revision" value="${status.control.revision}">
    <button name="action" value="stop" style="background:#a32918">긴급 중지</button>
    ${status.control.reasons.includes('emergency_stop') ? '<p class="warning">모든 새 주문 중지 중</p><button name="action" value="resume">수동 중지 해제 승인</button>' : ''}
    </form><details><summary>중지와 복구 이력</summary>
    <ul>${status.control.history.map((row) => `<li>${escapeText(row.at)} · ${actions[row.action]}${row.failures?.map((reason) => ` · ${restrictionsKo[reason]}`).join('') ?? ''}</li>`).join('')}</ul></details></section>`
        : ''
    }
    <section><div class="row"><h2>운용 현황</h2><a href="/">새로고침</a></div>
    <dl>
      <div class="row"><dt>대상 계좌</dt><dd>${escapeText(accountLabel)}</dd></div>
      <div class="row"><dt>전략 버전</dt><dd>${escapeText(strategyVersion.trim()) || '미확인'}</dd></div>
      <div class="row"><dt>전략 승인</dt><dd>${strategyApproved ? '승인됨' : '<span class="warning">미승인</span>'}</dd></div>
      <div class="row"><dt>감독 연결</dt><dd>${supervision[status.supervision]}</dd></div>
    </dl></section>
    ${supervisionSection(status, nonce)}${unattendedSection(status, nonce)}${pulse ? supervise(pulse) : ''}
    <section><h2>현재 제한</h2>${
      restrictions.length
        ? `<ul>${restrictions.map((item) => `<li>${escapeText(item)}</li>`).join('')}</ul>`
        : '<p class="note">추가 제한 없음</p>'
    }</section>${status.control ? orderProgress(status.control) + lossReview(status.control, nonce) + notificationSection(status.control.notification) : ''}${accountSection(status.account)}${withReports ? '<section><a href="/reports">전진 모의 운용 보고서</a></section>' : ''}`);
}
