// ==UserScript==
// @name         Target Circle Card QFX downloads
// @description  Download posted Target Circle Card activity as QFX.
// @version      1.0.1
// @match        https://mytargetcirclecard.target.com/*
// @launchUrl    https://mytargetcirclecard.target.com/home
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==

  const origin = "https://mytargetcirclecard.target.com";
  const homePath = "/home";
  const historyPath = "/account/transaction-history";
  const summaryPath = "/services/api/accounts/v1/accountsummary";
  const activityPath = "/services/api/transactions/v1/dtlpostedtransactions";
  const readCount = 1000;

  function uniqueTargetValue(candidates) {
    const present = candidates.filter(value => value != null && value !== "");
    if (!present.every(value => typeof value === "string" && /^[\x21-\x7e]+$/.test(value))) return undefined;
    const values = new Set(present);
    return values.size === 1 ? present[0] : undefined;
  }

  async function targetSession(ctx) {
    const globals = window.GLOBAL_VARIABLES;
    const bankId = uniqueTargetValue([Number.isSafeInteger(globals?.bankId) ? String(globals.bankId) : globals?.bankId]);
    if (!bankId) return { reason: "missing-bank-id" };
    const response = await ctx.request({ path: homePath, method: "GET", headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("Target home request failed.");
    const html = ctx.parseHtml(new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer()));
    const tokens = Array.from(html.querySelectorAll('input[name="ecs-csrf-value"]'), input => input.getAttribute("value"));
    const token = uniqueTargetValue(tokens);
    if (!token) return { reason: "missing-csrf-token" };
    return { bankId, token };
  }

  function targetHeaders({ bankId, token }) {
    return { Accept: "application/json", bankid: bankId, "x-csrf-token": token };
  }

  async function targetAccounts(ctx, session) {
    const response = await ctx.request({ path: summaryPath, method: "GET", headers: targetHeaders(session) });
    if (!response.ok) throw new Error("Target account summary request failed.");
    const bytes = await response.arrayBuffer();
    let entries;
    try {
      entries = parseTargetAccountSummary(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.accounts;
    } catch {
      return { reason: "invalid-account-summary" };
    }
    if (!Array.isArray(entries)) return { reason: "invalid-account-summary" };

    const identifiers = new Set();
    const suffixes = new Set();
    const accounts = [];
    for (const entry of entries) {
      const mask = entry?.accountIdentifier?.maskedValue;
      const matched = typeof mask === "string" ? /^\d+\*+(\d{4})$/.exec(mask) : null;
      const last4 = matched?.[0] === mask ? matched?.[1] : undefined;
      const identifier = entry?.customerExternalIdentifier;
      const balanceMinor = entry?.currentBalanceAmount;
      if (!last4 || typeof identifier !== "string" || !identifier.trim() || /[\x00-\x1f\x7f]/.test(identifier) ||
          !Number.isSafeInteger(balanceMinor)) return { reason: "invalid-account-summary" };
      if (identifiers.has(identifier) || suffixes.has(last4)) return { reason: "ambiguous-account-summary" };
      identifiers.add(identifier);
      suffixes.add(last4);
      const id = await hashAccountKey(JSON.stringify([session.bankId, identifier]), "bgfin.target.v1.");
      accounts.push({ id, key: `${id}.${last4}`, family: "card", last4, label: `Credit card …${last4}`,
        customerExternalIdentifier: identifier, balanceMinor });
    }
    return accounts;
  }

  function targetActivityTime(now = new Date()) {
    const pad = (value) => String(value).padStart(2, "0");
    const offset = -now.getTimezoneOffset();
    const absolute = Math.abs(offset);
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join(":");
    return `${localToday(now)}T${time}${offset < 0 ? "-" : "+"}${pad(Math.trunc(absolute / 60))}:${pad(absolute % 60)}`;
  }

  const targetAdapter = {
    id: "target",
    label: "Target Circle Card",
    origins: [origin],
    formats: ["QFX"],
    retryOnRequestFailure: false,
    isReadyPage(location) {
      return location.pathname === homePath || location.pathname === historyPath;
    },
    validationMessage(reason) {
      switch (reason) {
        case "missing-bank-id":
          return "Target bankId is missing from the signed-in page.";
        case "missing-csrf-token":
          return "Target CSRF token (ecs-csrf-value) is missing or ambiguous on /home.";
        case "invalid-account-summary":
          return "Target returned an invalid account summary. Check the session and select Refresh.";
        case "ambiguous-account-summary":
          return "Target account summary contains accounts that cannot be distinguished. No file was sent.";
        case "capped-activity":
          return "Target returned the 1000-row limit; download a shorter date range";
        case "outside-date-range":
          return "Target returned a posting outside the selected date range. No file was sent.";
      }
    },
    async listAccounts(ctx) {
      const session = await targetSession(ctx);
      return session.reason ? session : targetAccounts(ctx, session);
    },
    buildDownloadRequest(account, from, to, session) {
      if (!validRange(from, to) || !/^\d{4}$/.test(account.last4)) throw new Error("Invalid Target download request.");
      return {
        path: activityPath,
        method: "POST",
        headers: {
          ...targetHeaders(session),
          "Content-Type": "application/json",
          preferredlanguage: "EN",
          activitydatetime: targetActivityTime(),
        },
        body: JSON.stringify({
          transactionDate: from,
          transactionDateEnd: to,
          transactionDateRelationalOperator: "BETWEEN",
          pageNumber: 1,
          readCount,
          flexLinePay: false,
          customerExternalIdentifier: account.customerExternalIdentifier,
        }),
      };
    },
    async fetchDownload(ctx, account, from, to) {
      const session = await targetSession(ctx);
      if (session.reason) return { reason: session.reason };
      const balanceDay = localToday();
      const accounts = await targetAccounts(ctx, session);
      if (accounts.reason) return accounts;
      const selected = accounts.find(candidate => candidate.key === account.key);
      if (!selected) return { reason: "wrong-account" };
      const response = await ctx.request(this.buildDownloadRequest(selected, from, to, session));
      if (!response.ok) throw new Error("Target activity request failed.");
      const bytes = await response.arrayBuffer();
      try {
        const activity = parseTargetActivity(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (activity?.responseCode !== "success" || activity.reasonCode !== "success" ||
            !Array.isArray(activity.transactions)) return { reason: "invalid-activity" };
        const { transactions } = activity;
        if (transactions.length >= readCount) return { reason: "capped-activity" };
        if (transactions.some(row => !validDate(row?.postDate))) return { reason: "invalid-activity" };
        if (transactions.some(({ postDate }) => postDate < from || postDate > to))
          return { reason: "outside-date-range" };
        const currentBalance = to === balanceDay && to === localToday() ? selected.balanceMinor : undefined;
        const result = await targetQfx(transactions, selected.last4, from, to, currentBalance);
        if (result.reason) return result;
        return new Response(result.text, { headers: { "Content-Type": "application/x-ofx; charset=UTF-8" } });
      } catch {
        return { reason: "invalid-activity" };
      }
    },
    validateResponse(text, account, from, to) {
      if (!text.startsWith(targetQfxHeader)) return { ok: false, reason: "not-ofx" };
      return validateOfx(text.slice(targetQfxHeader.length), account.family, account.last4, from, to);
    },
    filename(account, from, to) {
      if (!/^\d{4}$/.test(account.last4) || !validRange(from, to))
        throw new Error("Invalid account mask or download dates.");
      return `Target${account.last4}_Activity_${from}_${to}.qfx`;
    },
  };

  if (typeof module !== "undefined" && typeof document === "undefined") {
    module.exports = { targetAdapter, targetActivityTime, requestSameOrigin };
    return;
  }
  mountPanel(targetAdapter);
