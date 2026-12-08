/**
 * Knowledge query routing: parses a natural-language query, translates it to a
 * read-only SQLite SELECT and validates the result.
 *
 * The implementation is split into parsing, SQL translation/safety and the
 * temporary database runtime; this file keeps the public import path stable.
 */

export { parseCountToken, tagFilterOf, sourceFilterOf, scopeOf, groupByTarget, categoryOf, recentSubjectOf } from './knowledge-query-parse.js';
export { routeKnowledgeQuery, translateToSql, isSafeSelect } from './knowledge-query-sql.js';
export { openQueryDatabase, runSqlQuery, formatSqlResult } from './knowledge-query-runtime.js';
