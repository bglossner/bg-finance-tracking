// ==UserScript==
// @name         Bank of America CSV downloads
// @description  Download posted Bank of America activity as CSV from the signed-in account overview.
// @version      1.1.0
// @match        https://secure.bankofamerica.com/accounts-home/
// @match        https://secure.bankofamerica.com/accounts-home/?*
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==

  const origin = "https://secure.bankofamerica.com";
  const overviewPath = "/accounts-home/";
  const listPath = "/ogateway/ps-dashboard/online/decorate-accounts-overview/v1?request_locale=en-us";
  const depositPath = "/ogateway/addapi/v1/activity";
  const depositPageLimit = 40;
  const detailsPath = "/myaccounts/brain/redirect.go";
  const cardPath = "/myaccounts/details/card/download-transactions.go";
  const opaqueToken = /^[\x21-\x7e]{1,2048}$/;
  const lastFour = (value) => typeof value === "string" ? /(\d{4})$/.exec(value.trim())?.[1] : undefined;
  const hasToken = (value) => typeof value === "string" && opaqueToken.test(value);

  function readAccounts(payload) {
    const categories = payload?.["decorate-accounts-overview"]?.["global-navigation"]?.productCategories;
    if (!Array.isArray(categories)) throw new Error("BofA account data has an unfamiliar shape.");
    const accounts = new Map();
    const labels = new Set();
    for (const category of categories) {
      let family;
      if (category?.categoryType === "Banking") family = "deposit";
      if (category?.categoryType === "Credit Cards") family = "card";
      if (!family) continue;
      if (!Array.isArray(category.accounts)) throw new Error("BofA account data has an unfamiliar shape.");
      for (const account of category.accounts) {
        const id = account?.adx;
        const last4 = lastFour(account?.name);
        if (!hasToken(id) || !last4) continue;
        const label = `${family === "deposit" ? "Deposit account" : "Credit card"} …${last4}`;
        if (accounts.has(id)) {
          if (accounts.get(id).label !== label) throw new Error("BofA returned conflicting account details.");
          continue;
        }
        if (labels.has(label)) throw new Error("BofA returned accounts with the same masked label.");
        labels.add(label);
        accounts.set(id, { id, family, last4, label });
      }
    }
    return [...accounts.values()];
  }

  function readStatementPeriods(html) {
    const closed = new Map();
    const ids = new Set();
    let current;
    for (const option of html.querySelectorAll("#select_transaction > option")) {
      const name = option.getAttribute("name");
      const id = option.getAttribute("value");
      if (!hasToken(id) || ids.has(id)) throw new Error("BofA statement periods are invalid.");
      ids.add(id);
      if (name === "transaction_period" && !current) {
        current = id;
        continue;
      }
      const date = /^transaction_period_date_(\d{2})_(\d{2})_(\d{4})$/.exec(name ?? "");
      if (!date) throw new Error("BofA statement periods are invalid.");
      const close = bofaIsoDate(`${date[1]}/${date[2]}/${date[3]}`);
      if (closed.has(close)) throw new Error("BofA statement periods are invalid.");
      closed.set(close, id);
    }
    return { current, closed };
  }

  function statementPeriods({ current, closed }, from, to) {
    const dates = [...closed.keys()].sort();
    // The first listed close has no known preceding period. Include both
    // adjacent exports when a requested date falls on a closing day.
    if (!dates.length || from <= dates[0]) return null;
    const latest = dates.at(-1);
    if (to >= latest && !current) return null;
    const periods = dates.slice(1).map((end, i) => ({ id: closed.get(end), start: dates[i], end }))
      .filter(({ start, end }) => end >= from && start <= to);
    // Historical attachments identify a month, so the header cannot distinguish
    // two different closing dates in that month.
    if (periods.some(({ end }) => dates.some(date => date !== end && date.slice(0, 7) === end.slice(0, 7)))) return null;
    const monthIndex = (date) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
    // The picker gives closing dates only. A missing month leaves the opening of
    // the later period unknown.
    if (periods.some(({ start, end }) => monthIndex(end) - monthIndex(start) > 1)) return null;
    if (to >= latest) periods.push({ id: current, start: latest });
    return periods;
  }

  function matchesCardFile(response, last4, end) {
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const match = /^attachment\s*;\s*filename\s*=\s*(?:"([^"]+)"|([^;\s]+))\s*$/i.exec(disposition);
    const filename = match?.[1] ?? match?.[2];
    const mask = filename && /^([A-Za-z\d _-]+)_(\d{4})\.csv$/i.exec(filename);
    if (!mask || mask[2] !== last4) return false;
    if (!end) return /^current(?:[ _-]*transactions)?$/i.test(mask[1]);
    const month = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" })
      .format(new Date(`${end}T00:00:00Z`));
    return mask[1].replaceAll(" ", "").toLowerCase() === `${month}${end.slice(0, 4)}`.toLowerCase();
  }

  async function requestOk(ctx, spec) {
    const response = await ctx.request(spec);
    if (!response.ok) throw new Error("BofA request failed.");
    return response;
  }

  async function readJson(response, InvalidResponse = Error) {
    const bytes = await response.arrayBuffer();
    try {
      // Recover the JSON number's exact decimal text for amount fields.
      const amountText = (key, value, context) => {
        if (key !== "amount" || typeof value !== "number") return value;
        if (!context?.source) throw new Error("Decimal source text unavailable.");
        return context.source;
      };
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const parsed = JSON.parse(body, amountText);
      return typeof parsed === "string" ? JSON.parse(parsed, amountText) : parsed;
    } catch {
      throw new InvalidResponse("BofA did not return valid JSON.");
    }
  }

  function activityStart(value) {
    const { month, day, year } = value ?? {};
    if (![month, day, year].every(part => typeof part === "string" || Number.isInteger(part)))
      throw new InvalidCsv("BofA activity has an invalid date.");
    return bofaIsoDate(`${month}/${day}/${year}`);
  }

  function csvResponse(columns, rows) {
    const quote = (cell) => `"${cell.replaceAll('"', '""')}"`;
    const records = [columns, ...rows].map(row => row.map(quote).join(","));
    return new Response(`${records.join("\r\n")}\r\n`, { headers: { "Content-Type": "text/csv; charset=UTF-8" } });
  }

  function readDepositPage(payload, account) {
    const activity = payload?.payload?.depositActivity;
    const identifier = activity?.summary?.account?.identifier;
    if (!identifier || typeof identifier.adx !== "string" || typeof identifier.formattedAccountNumber !== "string")
      throw new InvalidCsv("BofA deposit activity has an unfamiliar account shape.");
    if (identifier.adx !== account.id || lastFour(identifier.formattedAccountNumber) !== account.last4)
      return { reason: "wrong-account" };
    const transactions = activity?.transactionList?.transactions;
    const paging = payload?.pagingRules;
    if (!Array.isArray(transactions) || !paging || typeof paging !== "object" || Array.isArray(paging))
      throw new InvalidCsv("BofA deposit activity has an unfamiliar shape.");
    if (!Object.hasOwn(paging, "pagingNextPageItemToken"))
      throw new InvalidCsv("BofA deposit activity has an unfamiliar paging state.");
    const next = paging.pagingNextPageItemToken;
    if (next !== null && next !== "" && !hasToken(next))
      throw new InvalidCsv("BofA deposit activity has an invalid paging state.");
    const start = activityStart(activity.formattedAttributes?.activityDate);
    return { next, start, transactions };
  }

  function depositPosting(transaction, account) {
    const status = transaction?.status?.value;
    if (typeof status !== "string" || !status.trim()) throw new InvalidCsv("BofA transaction status is missing.");
    const state = status.trim().toLowerCase();
    const completed = state === "completed";
    const owner = transaction.accountIdentifier?.adxid;
    if ((completed || owner !== undefined) && owner !== account.id)
      return { reason: "wrong-account" };
    if (!completed) return { content: state };
    const cells = [
      transaction.formattedPostedDate,
      transaction.preferredDescription,
      transaction.amount?.amount,
      transaction.actualRunningBalanceAmount?.amount ?? "",
    ];
    if (cells.some(cell => typeof cell !== "string") || !cells[1].trim())
      throw new InvalidCsv("BofA deposit activity has an unfamiliar transaction.");
    const [rawDate, description, amount, balance] = cells;
    const date = bofaIsoDate(rawDate);
    const content = JSON.stringify([
      date, description.trim().replace(/\r\n?/g, "\n"), bofaCents(amount), balance.trim() ? bofaCents(balance) : null,
    ]);
    return { date, cells, content };
  }

  async function downloadDeposits(ctx, account, from, to, buildRequest) {
    const rows = [];
    const requested = new Set();
    const byToken = new Map();
    let startingToken;
    let previousDate;
    let earliestStart;
    let descending = true;
    for (let page = 0; page < depositPageLimit; page++) {
      const response = await requestOk(ctx, buildRequest(account, from, to, startingToken));
      const { next, start, transactions, reason } = readDepositPage(await readJson(response, InvalidCsv), account);
      if (reason) return { reason };
      if (next && requested.has(next)) return { reason: "pagination-loop" };
      if (!earliestStart || start < earliestStart) earliestStart = start;
      for (const transaction of transactions) {
        const posting = depositPosting(transaction, account);
        if (posting.reason) return { reason: posting.reason };
        if (posting.date && posting.date < start) throw new InvalidCsv("BofA posting precedes the page's start date.");
        const token = transaction.transactionToken;
        if (token != null && token !== "") {
          if (!hasToken(token)) throw new InvalidCsv("BofA transaction has an invalid token.");
          if (byToken.has(token)) {
            if (byToken.get(token) !== posting.content) return { reason: "transaction-conflict" };
            continue;
          }
          byToken.set(token, posting.content);
        }
        if (!posting.date) continue;
        const { date, cells } = posting;
        if (previousDate && date > previousDate) descending = false;
        previousDate = date;
        if (date >= from && date <= to) rows.push(cells);
      }

      // Corroborate the date bound with the completed postings. An earlier
      // day is required because a page can split the inclusive start day.
      if (descending && start <= from && previousDate && previousDate < from) return csvResponse(bofaDepositColumns, rows);
      if (!next) return earliestStart <= from ? csvResponse(bofaDepositColumns, rows) : null;
      requested.add(next);
      startingToken = next;
    }
    return { reason: "pagination-limit" };
  }

  const bofaAdapter = {
    id: "bofa",
    label: "Bank of America",
    origins: [origin],
    formats: ["CSV"],
    isReadyPage(location) {
      return location.pathname === overviewPath;
    },
    async listAccounts(ctx) {
      const response = await requestOk(ctx, {
        path: listPath,
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      });
      const accounts = readAccounts(await readJson(response));
      return Promise.all(accounts.map(async (account) => ({
        ...account,
        key: await hashAccountKey(account.id, "bgfin.bofa.v1."),
      })));
    },
    buildDownloadRequest(account, from, to, token) {
      if (!validRange(from, to) || !hasToken(account.id)) throw new Error("Invalid BofA download request.");
      if (account.family === "deposit") {
        const pagingRules = { pagingRequestedItemCount: 50 };
        if (token !== undefined) {
          if (!hasToken(token)) throw new Error("Invalid BofA pagination token.");
          pagingRules.pagingStartingItemToken = token;
        }
        return {
          path: depositPath,
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json; charset=UTF-8",
            "request-locale": "en-us", "x-boa-flow": "SPA" },
          body: JSON.stringify({ payload: { accountToken: account.id }, pagingRules }),
        };
      }
      if (account.family !== "card" || !hasToken(token)) throw new Error("Invalid BofA download request.");
      const query = new URLSearchParams({
        adx: account.id, stx: token, target: "downloadStmtFromDateList", formatType: "csv",
      });
      return { path: `${cardPath}?${query}`, method: "GET", headers: { Accept: "text/csv, application/csv" } };
    },
    async fetchDownload(ctx, account, from, to) {
      if (!validRange(from, to) || !hasToken(account.id)) throw new Error("Invalid BofA download request.");
      if (account.family === "deposit") {
        try {
          return await downloadDeposits(ctx, account, from, to, this.buildDownloadRequest);
        } catch (error) {
          if (error instanceof InvalidCsv) return { reason: "invalid-activity" };
          throw error;
        }
      }
      if (account.family !== "card") throw new Error("Invalid BofA download request.");
      const query = new URLSearchParams({
        source: "overview", target: "acctDetails", request_locale: "en-us", adx: account.id,
      });
      const details = await requestOk(ctx, {
        path: `${detailsPath}?${query}`, method: "GET", headers: { Accept: "text/html" },
      });
      const periods = statementPeriods(readStatementPeriods(ctx.parseHtml(await details.text())), from, to);
      if (periods === null) return null;
      const byReference = new Map();
      for (const { id, start, end } of periods) {
        const response = await requestOk(ctx, this.buildDownloadRequest(account, from, to, id));
        if (!matchesCardFile(response, account.last4, end)) throw new Error("BofA card export has an unexpected account or period.");
        const text = await this.decodeResponse(await response.blob());
        for (const row of readBofaCsv(text, "card").rows) {
          if (row.postedDate < start || (end && row.postedDate > end))
            throw new Error("BofA card export has a posting outside its statement period.");
          const seen = byReference.get(row.reference);
          if (seen && (seen.postedDate !== row.postedDate || seen.payee !== row.payee || seen.amountMinor !== row.amountMinor))
            throw new Error("BofA card exports disagree on a reference number.");
          if (!seen) byReference.set(row.reference, row);
        }
      }
      const rows = [...byReference.values()].filter(({ postedDate }) => postedDate >= from && postedDate <= to)
        .map(row => row.cells);
      return csvResponse(bofaCardColumns, rows);
    },
    async decodeResponse(blob) {
      return new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
    },
    validateResponse(text, account, from, to) {
      try {
        const { rows, ending } = readBofaCsv(text, account.family);
        if (!validRange(from, to) || rows.some(({ postedDate }) => postedDate < from || postedDate > to) ||
            (ending?.asOf && (ending.asOf < from || ending.asOf > to))) return { ok: false, reason: "not-csv" };
        return rows.length ? { ok: true } : { ok: false, reason: "no-transactions" };
      } catch (error) {
        if (error instanceof InvalidCsv) return { ok: false, reason: "not-csv" };
        throw error;
      }
    },
    filename(account, from, to) {
      if (typeof account.last4 !== "string" || !/^\d{4}$/.test(account.last4) || !validRange(from, to))
        throw new Error("Invalid account mask or download dates.");
      return `BofA${account.last4}_Activity_${from}_${to}.csv`;
    },
  };

  if (typeof window === "undefined") {
    if (typeof module !== "undefined") module.exports = { bofaAdapter, readAccounts, readStatementPeriods, requestSameOrigin };
    return;
  }
  mountPanel(bofaAdapter);
