/**
 * The slice of Node's built-in `node:sqlite` this package uses.
 *
 * The repository pins `@types/node` 20, which predates `node:sqlite` (Node
 * 22.5+). Declaring only the used surface keeps the enterprise package
 * dependency-free while the service's runtime (Node 24) supplies the real
 * implementation. When the repository moves to `@types/node` 24 this file can
 * be deleted.
 */
declare module "node:sqlite" {
  export interface StatementResultingChanges {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export class StatementSync {
    run(...params: unknown[]): StatementResultingChanges;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  }

  export class DatabaseSync {
    constructor(
      path: string,
      options?: {
        open?: boolean;
        readOnly?: boolean;
        enableForeignKeyConstraints?: boolean;
        timeout?: number;
      },
    );
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
