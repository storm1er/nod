import { z } from 'zod';
import type { Pool } from 'pg';
import { ownerTimeZoneSql } from './preferences.ts';
import { withdrawnSql } from './turn-chain.ts';
export function activeThreadSql(alias = 'm') {
  return `${alias}.thread_id=(SELECT th.id FROM threads th WHERE th.owner_id=${alias}.owner_id AND th.archived_at IS NULL)`;
}

const bound = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const inputSchema = z
  .object({
    query: z.string().trim().min(1).max(4000).optional(),
    before: z.uuid().optional(),
    cursor: z.uuid().optional(),
    from: bound.optional(),
    to: bound.optional(),
    around: z.uuid().optional(),
    order: z.enum(['relevance', 'newest']).default('relevance'),
  })
  .refine((input) => input.query || input.around || input.from || input.to, {
    message: 'Search with query, from or to, or read around a result id.',
  })
  .refine(({ from, to }) => !from || !to || from.includes('T') === to.includes('T'), {
    message: 'Use two local dates or two timestamps with UTC offsets.',
  })
  .refine(({ from, to }) => !from || !to || Date.parse(from) <= Date.parse(to), {
    message: 'The start must not follow the end.',
  });

export interface HistoryMessage {
  id: string;
  role: string;
  text: string;
  shortened: boolean;
  created_at: Date;
  match?: boolean;
  chat?: string;
}

export function createHistorySearch({
  pool,
  ownerId,
  standing = false,
  includeTurns = true,
}: {
  pool: Pick<Pool, 'query'>;
  ownerId: string;
  standing?: boolean;
  includeTurns?: boolean;
}) {
  const kept = (alias: string) =>
    standing ? ` AND NOT (${alias}.role='user' AND ${withdrawnSql(alias)})` : '';
  return async function search(raw: unknown, size = 20) {
    const { query, before, cursor, from, to, around, order } = inputSchema.parse(raw);
    if (around) {
      const { rows } = await pool.query<HistoryMessage>(
        `WITH target AS (
           SELECT m.created_at,m.id,m.bot_id FROM messages m WHERE m.id=$2 AND m.owner_id=$1 AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
           UNION ALL
           (SELECT m.created_at,m.id,m.bot_id FROM turns u JOIN messages m ON m.turn_id=u.id AND m.owner_id=u.owner_id AND m.thread_id=u.thread_id
            WHERE u.id=$2 AND u.owner_id=$1 AND ${activeThreadSql('u')} AND m.hidden_at IS NULL
            ORDER BY m.created_at,m.id LIMIT 1)),
         hit AS (SELECT created_at,id,bot_id FROM target LIMIT 1),
         nearby AS (
           (SELECT m.* FROM messages m,hit WHERE m.owner_id=$1 AND m.hidden_at IS NULL AND ${activeThreadSql('m')} AND m.bot_id IS NOT DISTINCT FROM hit.bot_id AND (m.created_at,m.id)<(hit.created_at,hit.id) ORDER BY m.created_at DESC,m.id DESC LIMIT 5)
           UNION ALL (SELECT m.* FROM messages m,hit WHERE m.id=hit.id)
           UNION ALL (SELECT m.* FROM messages m,hit WHERE m.owner_id=$1 AND m.hidden_at IS NULL AND ${activeThreadSql('m')} AND m.bot_id IS NOT DISTINCT FROM hit.bot_id AND (m.created_at,m.id)>(hit.created_at,hit.id) ORDER BY m.created_at,m.id LIMIT 5))
         SELECT id,role,CASE WHEN id=(SELECT id FROM hit) THEN text ELSE left(text,6000) END AS text,
           id<>(SELECT id FROM hit) AND length(text)>6000 AS shortened,turn_id,created_at,
           COALESCE((SELECT b.name FROM bots b WHERE b.id=nearby.bot_id AND b.owner_id=$1),'Nod') AS chat
         FROM nearby ORDER BY created_at,id`,
        [ownerId, around],
      );
      if (!rows.length) throw new Error('This history result is unavailable.');
      return { messages: rows, complete: true, totalMatches: 1, nextCursor: null };
    }
    const boundary = before
      ? (
          await pool.query<{ at: Date }>(
            `SELECT m.created_at AS at FROM messages m WHERE m.id=$2 AND m.owner_id=$1 AND m.hidden_at IS NULL AND ${activeThreadSql('m')}
           UNION ALL SELECT u.created_at FROM turns u WHERE u.id=$2 AND u.owner_id=$1 AND ${activeThreadSql('u')} LIMIT 1`,
            [ownerId, before],
          )
        ).rows[0]
      : undefined;
    if (before && !boundary) throw new Error('This history result is unavailable.');
    const terms = `WITH terms AS (SELECT replace(plainto_tsquery('english',coalesce($2,''))::text,'&','|')::tsquery AS q,
      ${ownerTimeZoneSql} AS zone,
      (SELECT th.id FROM threads th WHERE th.owner_id=$1 AND th.archived_at IS NULL) AS thread_id)`;
    const timestamp = (from ?? to)?.includes('T');
    const type = timestamp ? 'timestamptz' : 'date';
    const scope = (alias: string) => {
      const created = timestamp
        ? `${alias}.created_at`
        : `(${alias}.created_at AT TIME ZONE terms.zone)::date`;
      return `${alias}.owner_id=$1 AND ${alias}.thread_id=terms.thread_id
        AND ($3::timestamptz IS NULL OR (${alias}.created_at,${alias}.id)<($3,$4::uuid))
        AND ($5::${type} IS NULL OR ${created}>=$5)
        AND ($6::${type} IS NULL OR ${created}<=$6)`;
    };
    const where = (alias: string, column: string) =>
      query ? `${scope(alias)} AND to_tsvector('english',${column}) @@ terms.q` : scope(alias);
    const ordered = (alias: string, column: string) =>
      `${query && order === 'relevance' ? `ts_rank_cd(to_tsvector('english',${column}),terms.q,1) DESC,` : ''}${alias}.created_at DESC,${alias}.id DESC`;
    const values = [
      ownerId,
      query ?? null,
      boundary?.at ?? null,
      before ?? null,
      from ?? null,
      to ?? null,
    ];
    const [turns, page] = await Promise.all([
      includeTurns
        ? pool.query(
            `${terms} SELECT u.id,left(u.prompt,200) AS title,u.status,u.source,u.created_at,split_part(u.channel,':',1) AS channel
       FROM turns u CROSS JOIN terms WHERE ${where('u', 'u.prompt')} ORDER BY ${ordered('u', 'u.prompt')} LIMIT 15`,
            values,
          )
        : Promise.resolve({ rows: [] }),
      pool.query<HistoryMessage & { place: string; total: number }>(
        `${terms}, docs AS (
         SELECT m.id,m.owner_id,m.turn_id,m.role,m.text,m.created_at,${query && order === 'relevance' ? "to_tsvector('english',m.text)" : 'NULL::tsvector'} AS v
         FROM messages m CROSS JOIN terms WHERE ${where('m', 'm.text')} AND m.hidden_at IS NULL${kept('m')}),
       corpus_size AS (
         SELECT CASE WHEN (SELECT count(*) FROM (SELECT DISTINCT lexeme FROM unnest(tsvector_to_array(to_tsvector('english',coalesce($2,'')))) lexeme) lex)>1
           THEN (SELECT count(*)::float8 FROM messages m CROSS JOIN terms WHERE ${scope('m')} AND m.hidden_at IS NULL${kept('m')})
           ELSE 1::float8 END AS n),
       weights AS (
         SELECT w,ln(1+((SELECT n FROM corpus_size)-count(*)+0.5)/(count(*)+0.5)) AS idf
         FROM (SELECT DISTINCT lexeme AS w FROM unnest(tsvector_to_array(to_tsvector('english',coalesce($2,'')))) lexeme) words
         JOIN docs ON docs.v @@ quote_literal(w)::tsquery GROUP BY w),
       scores AS (
         SELECT d.id,d.role,d.text,d.created_at,coalesce(sum(weights.idf),0) AS score
         FROM docs d LEFT JOIN weights ON d.v @@ quote_literal(weights.w)::tsquery
         GROUP BY d.id,d.role,d.text,d.created_at),
       ranked AS (
         SELECT id,role,text,created_at,row_number() OVER (ORDER BY ${query && order === 'relevance' ? 'score DESC,' : ''}created_at DESC,id DESC) AS place FROM scores),
       position AS (SELECT place FROM ranked WHERE id=$7::uuid),
       hits AS (SELECT * FROM ranked WHERE $7::uuid IS NULL OR place>(SELECT place FROM position) ORDER BY place LIMIT ${size + 1})
       SELECT hits.id,hits.role,left(hits.text,6000) AS text,length(hits.text)>6000 AS shortened,hits.created_at,hits.place,
         (SELECT count(*)::int FROM ranked) AS total FROM hits ORDER BY place`,
        [...values, cursor ?? null],
      ),
    ]);
    if (cursor && !page.rows.length) {
      const { rows } = await pool.query(
        `${terms} SELECT m.id FROM messages m CROSS JOIN terms WHERE ${where('m', 'm.text')} AND m.hidden_at IS NULL${kept('m')} AND m.id=$7::uuid`,
        [...values, cursor],
      );
      if (!rows.length) throw new Error('This history cursor does not match the search.');
    }
    const picked = page.rows.slice(0, size);
    const nextCursor = page.rows.length > size ? picked.at(-1)!.id : null;
    const { rows: messages } = picked.length
      ? await pool.query<HistoryMessage>(
          `WITH terms AS (
             SELECT replace(plainto_tsquery('english',coalesce($4,''))::text,'&','|')::tsquery AS q,
               (SELECT th.id FROM threads th WHERE th.owner_id=$1 AND th.archived_at IS NULL) AS thread_id),
           picked AS (
             SELECT m.id,m.thread_id,m.bot_id,m.created_at,ids.place
             FROM unnest($2::uuid[]) WITH ORDINALITY ids(id,place)
             CROSS JOIN terms
             JOIN messages m ON m.id=ids.id AND m.owner_id=$1 AND m.thread_id=terms.thread_id AND m.hidden_at IS NULL),
           neighbors AS (
             SELECT n.id,n.owner_id,n.role,n.text,n.turn_id,n.created_at,n.bot_id,p.id=n.id AS hit,p.place
             FROM picked p CROSS JOIN LATERAL (
               (SELECT b.id,b.owner_id,b.role,b.text,b.turn_id,b.created_at,b.bot_id FROM messages b
                WHERE b.owner_id=$1 AND b.thread_id=p.thread_id AND b.bot_id IS NOT DISTINCT FROM p.bot_id
                  AND b.hidden_at IS NULL AND (b.created_at,b.id)<(p.created_at,p.id)
                ORDER BY b.created_at DESC,b.id DESC LIMIT $3)
               UNION ALL
               (SELECT c.id,c.owner_id,c.role,c.text,c.turn_id,c.created_at,c.bot_id FROM messages c WHERE c.id=p.id)
               UNION ALL
               (SELECT a.id,a.owner_id,a.role,a.text,a.turn_id,a.created_at,a.bot_id FROM messages a
                WHERE a.owner_id=$1 AND a.thread_id=p.thread_id AND a.bot_id IS NOT DISTINCT FROM p.bot_id
                  AND a.hidden_at IS NULL AND (a.created_at,a.id)>(p.created_at,p.id)
                ORDER BY a.created_at,a.id LIMIT $3)
             ) n),
           shown AS (
             SELECT id,owner_id,role,text,turn_id,created_at,bot_id,bool_or(hit) AS match,min(place) AS place
             FROM neighbors GROUP BY id,owner_id,role,text,turn_id,created_at,bot_id)
           SELECT s.id,s.role,CASE WHEN length(s.text)<=1200 THEN s.text
             ELSE ts_headline('english',s.text,terms.q,'StartSel="",StopSel="",MaxWords=60,MinWords=20,MaxFragments=3,FragmentDelimiter=" … "') END AS text,
             length(s.text)>1200 AS shortened,s.turn_id,s.created_at,
             split_part(COALESCE(u.channel,'web'),':',1) AS channel,s.match,COALESCE(b.name,'Nod') AS chat
           FROM shown s CROSS JOIN terms LEFT JOIN turns u ON u.id=s.turn_id AND u.owner_id=$1
           LEFT JOIN bots b ON b.id=s.bot_id AND b.owner_id=$1
           WHERE TRUE${kept('s')} ORDER BY s.place,s.created_at,s.id`,
          [ownerId, picked.map((row) => row.id), query ? 1 : 0, query ?? null],
        )
      : { rows: [] as HistoryMessage[] };
    return {
      turns: turns.rows,
      messages,
      complete: !nextCursor,
      totalMatches: page.rows[0]?.total ?? 0,
      nextCursor,
    };
  };
}
