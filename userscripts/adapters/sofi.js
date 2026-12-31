// ==UserScript==
// @name         SoFi CSV downloads
// @description  Download checking and savings activity from the signed-in SoFi dashboard.
// @version      1.0.2
// @match        https://www.sofi.com/my/banking/accounts/
// @launchUrl    https://www.sofi.com/my/banking/accounts/
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==

  const origin = "https://www.sofi.com";
  const dashboardPath = "/my/banking/accounts/";
  const exportPath = "/money-transactions-hist-service/api/public/v1/accounts/transactions/export";
  const apolloPrefix = /^\s*window\.APOLLO_STATE\s*=\s*/;
  const pathId = /^[A-Za-z0-9_-]+$/;
  const csrfCookie = /^(?:SOFI_CSRF_COOKIE|SOFI_R_CSRF_TOKEN)=/;
  const printableToken = /^[\x21-\x7e]+$/;

  function readAccounts(html) {
    const stateScripts = [...html.querySelectorAll("head script:not([src])")]
      .map((script) => script.textContent)
      .filter((text) => apolloPrefix.test(text));
    if (stateScripts.length !== 1) throw new Error("SoFi account data is unavailable.");
    let state;
    try {
      state = JSON.parse(stateScripts[0].replace(apolloPrefix, "").replace(/;\s*$/, ""));
    } catch {
      throw new Error("SoFi account data has an unfamiliar shape.");
    }
    if (!state || typeof state !== "object" || Array.isArray(state))
      throw new Error("SoFi account data has an unfamiliar shape.");
    const accounts = new Map();
    for (const account of Object.values(state)) {
      const type = account?.__typename;
      if (type !== "CheckingAccount" && type !== "SavingsAccount") continue;
      const id = typeof account.id === "string" ? account.id :
        Number.isSafeInteger(account.id) && account.id >= 0 ? String(account.id) : "";
      const last4 = typeof account.accountNumber === "string" &&
        /^[\dXx*• -]*(\d{4})$/.exec(account.accountNumber.trim())?.[1];
      if (!pathId.test(id) || !last4) continue;
      const kind = type === "CheckingAccount" ? "Checking" : "Savings";
      const label = `${kind} …${last4}`;
      if (accounts.has(id) && accounts.get(id).label !== label)
        throw new Error("SoFi returned conflicting account details.");
      accounts.set(id, { id, family: "deposit", last4, label });
    }
    return [...accounts.values()];
  }

  function readCsrfToken(cookie) {
    const tokens = new Set(cookie.split(";").map((part) => part.trimStart())
      .filter((part) => csrfCookie.test(part))
      .map((part) => part.slice(part.indexOf("=") + 1)));
    if (tokens.size > 1) throw new ConflictingSessionTokens("SoFi supplied conflicting session tokens.");
    const [token] = tokens;
    if (!printableToken.test(token ?? "")) throw new Error("SoFi did not supply a session token.");
    return token;
  }

  function validateActivity(rows, from, to) {
    let inRange = false;
    let postedOutsideRange = false;
    for (const [rawDate, description, type, amount, , status] of rows) {
      const date = rawDate.trim();
      const valid = validDate(date);
      const dateInRange = valid && date >= from && date <= to;
      if (status.trim().toLowerCase() === "posted") {
        if (!valid || !description.trim() || !type.trim()) return { ok: false, reason: "not-csv" };
        try {
          toCents(amount);
        } catch {
          return { ok: false, reason: "not-csv" };
        }
        if (!dateInRange) postedOutsideRange = true;
      }
      if (dateInRange) inRange = true;
    }
    if (!inRange) return { ok: false, reason: "no-transactions" };
    return postedOutsideRange ? { ok: false, reason: "not-csv" } : { ok: true };
  }

  const sofiAdapter = {
    id: "sofi",
    label: "SoFi",
    origins: [origin],
    formats: ["CSV"],
    isReadyPage(location) {
      return location.pathname === dashboardPath;
    },
    async listAccounts(ctx) {
      const response = await ctx.request({ path: dashboardPath, method: "GET", allowSameOriginRedirect: true });
      if (!response.ok) throw new Error("SoFi account list request failed.");
      const accounts = readAccounts(ctx.parseHtml(await response.text()));
      return Promise.all(accounts.map(async (account) => ({
        ...account,
        key: await hashAccountKey(account.id, "bgfin.sofi.v1."),
      })));
    },
    getSessionToken() {
      return readCsrfToken(document.cookie);
    },
    buildDownloadRequest(account, from, to, token) {
      if (account.family !== "deposit" || typeof account.id !== "string" || !pathId.test(account.id) ||
          !validRange(from, to) || typeof token !== "string" || !printableToken.test(token)) {
        throw new Error("Invalid SoFi download request.");
      }
      const query = new URLSearchParams({ startDate: from, endDate: to });
      return {
        path: `${exportPath}/${account.id}?${query}`,
        method: "GET",
        headers: { Accept: "text/csv", "csrf-token": token },
      };
    },
    async decodeResponse(blob) {
      return new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
    },
    validateResponse(text, account, from, to) {
      return validateCsv(text, sofiCsvColumns, (rows) => validateActivity(rows, from, to));
    },
    filename(account, from, to) {
      if (typeof account.last4 !== "string" || !/^\d{4}$/.test(account.last4) || !validRange(from, to))
        throw new Error("Invalid account mask or download dates.");
      return `SoFi${account.last4}_Activity_${from}_${to}.csv`;
    },
  };

  if (typeof window === "undefined") {
    if (typeof module !== "undefined") module.exports = { sofiAdapter, parseHtml, requestSameOrigin, readAccounts, readCsrfToken };
    return;
  }
  mountPanel(sofiAdapter);
