export interface NormalizedTransaction {
  /** Signed integer in the account currency's minor units. */
  readonly amountMinor: number;
  /** Posted calendar date in YYYY-MM-DD format. */
  readonly postedDate: string;
  /** Stable source transaction ID for deduplication within the account. */
  readonly imported_id: string;
}

export type StatementExtension = '.csv' | '.qfx' | '.ofx';
export type AccountFamily = 'deposit' | 'card';

export interface StatementBalance {
  /** Signed balance in minor units through this calendar date, inclusively. */
  readonly asOf: string;
  readonly amountMinor: number;
}

export interface ParsedStatement<Row extends NormalizedTransaction> {
  readonly rows: Row[];
  readonly balance?: StatementBalance;
  readonly skippedPending?: number;
}

export type StatementReader<Row extends NormalizedTransaction> = (
  contents: Buffer, extension: StatementExtension, family?: AccountFamily,
) => ParsedStatement<Row> | Promise<ParsedStatement<Row>>;

export class InvalidStatement extends Error {}
