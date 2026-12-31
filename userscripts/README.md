# Bank activity downloads on Windows

## Install the bank launcher

1. In Tampermonkey, choose **Create a new script**, paste the full [bank launcher](bank-launcher.user.js), save it, and make sure it is enabled. The launcher also works with Greasemonkey 4.11 or later in Firefox.
2. Open the [Google homepage](https://www.google.com/) in a normal tab. From the userscript manager's menu, select **Open all bank import sites**. Chase, SoFi and Bank of America open in background tabs. Chrome's built-in new-tab page cannot run userscripts.
3. Use the browser's password manager to sign in. The launcher never reads or enters credentials. Install the individual bank scripts below to download statements.

If the manager has no tab-opening API, the command uses the browser's popup
mechanism. The browser may focus an opened tab or block some or all tabs. Open
any missing bank tabs manually, or allow popups for the Google homepage and retry.

## Install Chase in Tampermonkey

1. Install Tampermonkey from the browser's extension store. Use its Chrome, Edge, or Firefox release. [Tampermonkey downloads](https://www.tampermonkey.net/)
2. Open **Tampermonkey → Create a new script**. Replace the editor contents with the entire [Chase QFX userscript](chase-qfx-download.user.js) and save with **Ctrl+S**. Check that the script is enabled. If Chrome or Edge shows an **Allow User Scripts** toggle for Tampermonkey under the extension's details, turn it on.
3. Glossner signs in to Chase personally, completing any verification in the browser. Open or reload the signed-in accounts dashboard and select **Chase QFX** at the lower right. The script uses the existing page session and starts account lookup when glossner opens the panel.

Chase `1.1.1` updates the existing Tampermonkey entry. For a manual installation, replace the source in that entry and save. See [Bank userscript adapters](ADAPTERS.md) for generation and the next-bank checklist.

## Download activity

- Each row shows the account type and its last four digits. Use its **Start date** and **End date** for a single download. A row starts 30 days ago on first use. On a new dashboard load it starts three days before the most recent end date confirmed for that account. The end date defaults to today.
- For all accounts, use the dates beside **Download all**. The shared range starts at the earliest account's default start date and ends today. Editing the shared dates copies them to every row. Editing a row afterward affects that row's download button. Clicking **Download all** copies the shared dates to every row and uses them for the batch. A refusal appears on the affected row while the remaining downloads continue.
- For an initial import, set the start to the history cutoff from the Windows guide. For regular imports, check the importer’s next export date as well. It tracks imported transactions, while the panel tracks requested download coverage.
- Check the browser’s download list for every expected file, then select **Confirm file saved** for each completed file. Each account records its own confirmed end date. Request failures get one retry. Chrome or Edge may ask whether Chase can save multiple files. If a file is missing or the browser canceled it, repeat that account’s date range before confirming.
- Select **Refresh** in the blue header to restart account lookup, fetch fresh session data, and rebuild the rows from their saved dates. Refresh clears edits and unconfirmed downloads from the panel. It is disabled during a download batch.
- Files go to the browser’s normal download location, usually Windows **Downloads**, or the folder chosen in the browser prompt. Move only finished `.QFX` files into the private WSL importer inbox using the copy and rename steps in [Windows setup, section 6](../WINDOWS_SETUP.md#6-drop-bank-exports-weekly). The `Chase<last4>_Activity_<start>_<end>.QFX` names fit the Windows template’s `ChaseXXXX_Activity*.[qQ][fF][xX]` globs after setting each account’s last four digits in the private mapping.

The script stores only end dates in Chase-origin browser local storage under keys derived from SHA-256 hashes of account IDs. The adapter carries forward previously saved dates. Refresh or reload the dashboard to see updated defaults. The script requests a fresh session token from Chase for each download attempt and uses it in that request. Files are handed to the browser locally.

## Download messages

- **No transactions in this date range.** A successful OFX response supplied no statement or no posted transactions in the requested range. The script saves no file and keeps the saved date so the range can be checked again.
- **Chase returned an error (code N).** The OFX status reported an error. The panel displays only the numeric code from the status.
- **Chase did not return a valid QFX.** Chase returned HTML, JSON, or an invalid or incomplete OFX response.
- **Chase returned a different account or account type.** The response family or account suffix failed validation. QFX `ACCTID` can be plain digits, digits with a hyphen and an explicit four-digit suffix, or use `X`, `x`, or `*` in the account portion. The panel uses the explicit suffix after the hyphen or the final four digits of a plain value. A missing or malformed identifier fails validation.
- **Chase returned multiple statements.** Request a single account's QFX again.

If account lookup fails, check the Chase session and select **Refresh**. If the panel is absent after a dashboard reload, confirm that the script is enabled. Chase's built-in **Activity** download may still offer **Quicken Web Connect (QFX)** for the same account and range. The built-in download also works with the Windows handoff above.

The acquisition research found that Chase documents approved, consented access for third-party tools. This userscript uses Chase's dashboard requests in glossner's own session after glossner signs in. Glossner can review Chase's current terms before deciding whether to enable it. [Chase Digital Services Agreement](https://static.chasecdn.com/content/dam/legal-agreements/library/en/dsa_la/versions/dsa_la.pdf#page=12)

## Install SoFi in Tampermonkey

1. Open **Tampermonkey → Create a new script**. Paste the full [SoFi CSV userscript](sofi-csv-download.user.js) and save with **Ctrl+S**. Confirm that the script is enabled.
2. Glossner signs in to SoFi and opens the [SoFi banking accounts dashboard](https://www.sofi.com/my/banking/accounts/). Open **SoFi CSV** at the lower right to see masked checking and savings accounts.
3. Choose a whole-day range beside **Download all**, or use a row's dates and **Download CSV** for one account. Check Downloads for `SoFi<last4>_Activity_<from>_<to>.csv` before selecting **Confirm file saved**. A valid header without rows displays **No transactions in this date range**.
4. Add a private alias with `"bank": "sofi"` per account. Copy completed CSVs to the inbox, wait for the configured minimum file age, and run `ops/real/import.sh` in WSL. Check `skipped pending` and the latest posted balance result. [Windows setup](../WINDOWS_SETUP.md#6-drop-bank-exports-weekly)

For an existing installation, replace the source in the same Tampermonkey entry
with version `1.0.2` and save.

The script reads the dashboard's Apollo state from a detached HTML document.
The captured layout exposes no account-specific DOM attributes. It locates the
inline head script by the `window.APOLLO_STATE` assignment and parses the JSON as
text. The download uses the current value from `SOFI_CSRF_COOKIE` or
`SOFI_R_CSRF_TOKEN` as a same-origin request header. If the panel reports
conflicting session tokens, sign in again and retry. IDs, cookie values and
CSV data stay in memory until the selected file is handed to the browser.
Only confirmed coverage dates are saved in local
storage, indexed by an account hash.

## Install Bank of America in Tampermonkey

1. Open **Tampermonkey → Create a new script**. Paste the full [Bank of America CSV userscript](bofa-csv-download.user.js), save with **Ctrl+S**, and make sure it is enabled.
2. Glossner signs in and opens the [Bank of America account overview](https://secure.bankofamerica.com/accounts-home/). Open **Bank of America CSV** at the lower right. Confirm the account type and masked suffix.
3. Set the inclusive range from the importer's next export date. Use the dates beside **Download all** for a batch, or a row's dates and **Download CSV** for one account. Check Downloads for `BofA<last4>_Activity_<from>_<to>.csv` before selecting **Confirm file saved**. A valid empty range displays **No transactions in this date range**.
4. Configure a private `"bank": "bofa"` alias for each account with the matching `deposit` or `card` family. Drop completed files into the inbox and run `ops/real/import.sh`. Check the balance result for deposits and reconcile cards manually. [Windows setup](../WINDOWS_SETUP.md#6-drop-bank-exports-weekly)

For an existing installation, replace the source in the same Tampermonkey entry
with version `1.1.5` and save. Confirmed dates carry forward.

The script follows BofA deposit activity pages and writes completed postings
and their running balances in the selected date range. It verifies newest-first
posting dates within and across fetched pages and stops once a completed
posting predates the selected start date. This allows the complete start day
to span multiple pages. Each posting on a continuation page must identify
the selected account. The script reads both activity lists on each page and treats empty paging rules
as the end of the feed. Matching activity appears once across the two lists.
The script refuses a partial overlap when the order cannot establish which
copies to count.

If the feed ends before reaching an earlier posting, the script declines the
download because the API gives no independent proof of full account history.
It also declines out-of-order pages, repeated page tokens, and ranges that need
more than 40 pages. Use the bank's own CSV for dates outside that coverage.

For a card, the script reads the closing dates from the bank's statement picker,
requests each overlapping statement and current activity when applicable, and
takes the rows posted within the selected dates. It checks the account suffix
and checks any period prefix in the filename. The current period may use
`Current`, `Current Transaction`, or `Current Transactions`. A suffix-only
filename gives no period information, so the script checks the suffix and each
posting date against the selected statement's bounds. It keeps distinct card
rows with the same reference and merges exact copies across periods. It
preserves blank references and keeps the highest count of identical blank rows seen in either
period. Use whole-day overlaps between downloads. If BofA splits distinct but
identical blank-reference postings across the closing day, the merge can count
too few. Compare that day with the bank's exports.
Use the bank's own exports
for dates through the oldest closing date, gaps between statement months,
months with two closing dates, or when the script cannot verify a response.
The panel keeps the prior date in those cases. [BofA formats and reconciliation](../README.md#bank-of-america)

Account and statement tokens stay in memory. Requests use the signed-in
session on the same BofA origin. The script stores only confirmed end dates
under keys derived from hashes of the account IDs.
If two accounts have the same masked family label, use the bank's own
downloads and separate alias folders.

## Install Target Circle Card in Tampermonkey

For an existing installation, replace the script with version `1.0.1`.

1. Open **Tampermonkey → Create a new script**. Paste the full [Target Circle Card QFX userscript](target-qfx-download.user.js) and save with **Ctrl+S**.
2. Glossner signs in on the [Target Circle Card dashboard](https://mytargetcirclecard.target.com/home) and opens **Target Circle Card QFX** at the lower right. Each row shows the last four digits from Target's account summary. Check the suffix before exporting. The panel requires the summary to identify each account unambiguously.
3. Set an inclusive date range and select **Download QFX**. Check Downloads for `Target<last4>_Activity_<from>_<to>.qfx`, then select **Confirm file saved**. Target makes one activity request per account and range. If it returns 1,000 rows or more, the panel declines that file and asks for a shorter range.
4. Set `"bank": "target"` and the same account suffix on the private alias, then copy the completed file to the inbox. An export ending today includes the summary's current balance. [Target import setup and balance checks](../README.md#target-circle-card)

Tampermonkey documents that [`@grant none` disables its sandbox](https://www.tampermonkey.net/documentation.php?q=grant), and [page context is the default injection target](https://www.tampermonkey.net/documentation.php?q=sandbox). The script reads the page's bank ID there and fetches a fresh CSRF token from the same origin. Each request uses the selected account's identifier from a fresh account summary. The identifier stays in memory. Only confirmed download dates are saved under hashed account keys.
