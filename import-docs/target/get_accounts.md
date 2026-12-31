## Get Account Data

- Get bank data via: `window.GLOBAL_VARIABLES.bankId`
- Get XSRF Token via:
```js
await (await fetch("https://mytargetcirclecard.target.com/home", {
  "headers": {
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    "pragma": "no-cache",
    "priority": "u=0, i",
    "upgrade-insecure-requests": "1"
  },
  "body": null,
  "method": "GET",
  "mode": "cors",
  "credentials": "include"
})).text();
```

This returns HTML that has the following thing you want to select:
(html > body > input[name="ecs-csrf-value"]).value (it's value attribute value). This is a hidden input erased on render.

## Get Transaction Data

```js
fetch("https://mytargetcirclecard.target.com/services/api/transactions/v1/dtlpostedtransactions", {
  "headers": {
    "accept": "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    "activitydatetime": "YYYY-MM-DDTHH:MM:SS-08:00",
    "bankid": "<BANK_ID>",
    "cache-control": "no-cache",
    "content-type": "application/json",
    "preferredlanguage": "EN",
    "priority": "u=1, i",
    "x-csrf-token": "<XSRF_TOKEN>"
  },
  "referrer": "https://mytargetcirclecard.target.com/account/transaction-history",
  "body": "{\"transactionDate\":\"YYYY-MM-DD\",\"transactionDateEnd\":\"YYYY-MM-DD\",\"transactionDateRelationalOperator\":\"BETWEEN\",\"pageNumber\":1,\"readCount\":1000,\"flexLinePay\":false,\"customerExternalIdentifier\":\"<CUSTOMER_IDENTIFIER>\"}",
  "method": "POST",
  "mode": "cors",
  "credentials": "include"
})
```

Returns in JSON:
```json
{
    "errorDetails": null,
    "message": null,
    "responseCode": "success",
    "reasonCode": "success",
    "errorCode": null,
    "pagination": null,
    "acceptedOffers": 0,
    "transactions": [
        {
            "transactionAmount": <TRANSACTION AMOUNT for payment (i.e. -10, negative)>,
            "description": "AUTO PAYMENT - THANKS    *            <STATE CODE>",
            "merchandiseDescription": "AUTO PAYMENT - THANKS    *            <STATE CODE>",
            "merchantDescription": "AUTO PAYMENT - THANKS",
            "postDate": "YYYY-MM-DD",
            "transactionAccountNumber": {
                "maskedValue": "<ACCOUNT_START>******<ACCOUNT_LAST_4>",
                "eValue": null
            },
            "transactionCode": {
                "value": "<IGNORE THIS>",
                "display": "Payment"
            },
            "transactionDate": "YYYY-MM-DD",
            "transactionId": "<TRANSACTION_ID>"
        },
        {
            "transactionAmount": <TRANSACTION AMOUNT for interest (i.e. 10, positive)>,
            "description": "MINIMUM INTEREST CHARGE",
            "merchandiseDescription": "MINIMUM INTEREST CHARGE",
            "merchantDescription": "MINIMUM INTEREST CHARGE",
            "postDate": "YYYY-MM-DD",
            "transactionCode": {
                "value": "<IGNORE>",
                "display": "Interest"
            },
            "transactionDate": "YYYY-MM-DD",
            "transactionId": "<ALWAYS 0 for interest>"
        },
        {
            "transactionAmount": <TRANSACTION AMOUNT for buying something (i.e. 10, positive)>,
            "description": "TARGET <NUMBER>              <CITY/STATE>",
            "merchandiseDescription": "TARGET <NUMBER>              <CITY/STATE>",
            "merchantDescription": "TARGET <NUMBER>",
            "postDate": "YYYY-MM-DD",
            "transactionAccountNumber": {
                "maskedValue": "<IGNORE>******<LAST_4_CARD_USED>",
                "eValue": null
            },
            "transactionCode": {
                "value": "<IGNORE>",
                "display": "Sale"
            },
            "transactionDate": "YYYY-MM-DD",
            "transactionId": "<TRANSACTION_ID>"
        }
    ]
}
```

NOTE: The last 4 on card and last 4 on account may not match. Ignore that and still include the transaction regardless.

## What I want

Format this data into a QFX file if possible. If not possible, a CSV is fine.