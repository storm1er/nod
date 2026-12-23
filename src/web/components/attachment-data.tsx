import { Tooltip } from '../ui/tooltip';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkLinkDestinations } from '../lib/markdown';
import { ExternalLink, FileText, Folder, Plus } from '../ui/icons';
import { safeMessageLink } from '../lib/message-links';
import { formatNumber } from '../lib/date-format';
import { fileSize, textPreviewBytes } from '../lib/attachment-kind';
import { csvDelimiter, expandedBytes, expandedSize } from '../lib/convert';
import { ownedArtifactUrl } from '../lib/attachment-url';
import { errorMessage } from '../lib/api';
import {
  applyCsvEdits,
  applyWorkbookEdits,
  cellKey,
  formatExcelDate,
  hasUnsupportedXlsxParts,
  isDateNumberFormat,
  isEditableSheet,
  isValidUtf8,
  saveEditedArtifact,
} from '../lib/sheet-edit';
import type { Artifact } from '../../shared/contracts';
import type { ImagePreview } from './attachment-images';
import { FileGlyph } from './attachment-glyph';
import { Button } from '../ui/ui';
import { CodeView, codeLanguage, formatJson } from './attachment-code';
import {
  documentFrame,
  documentHtml,
  escapeForwarder,
  SandboxedFrame,
  sandboxedDocument,
} from './attachment-frame';
import { SlidesView } from './attachment-slides';
import { Tabs } from '../ui/tabs';

type DataKind =
  | 'markdown'
  | 'text'
  | 'csv'
  | 'spreadsheet'
  | 'html'
  | 'document'
  | 'presentation'
  | 'archive'
  | 'n8n-workflow';
type Sheet = {
  name: string;
  rows: string[][];
  editRows?: (string | undefined)[][];
  readOnlyCells?: ReadonlySet<string>;
  header: boolean;
  total: number;
  columns: number;
};

const previewRows = 202;
const previewColumns = 100;
const previewCellLength = 10_000;
const limits: Record<DataKind, number> = {
  markdown: textPreviewBytes,
  text: textPreviewBytes,
  csv: textPreviewBytes,
  html: textPreviewBytes,
  spreadsheet: textPreviewBytes,
  document: 25_000_000,
  presentation: 60_000_000,
  archive: 100_000_000,
  'n8n-workflow': textPreviewBytes,
};
const WorkflowCanvas = lazy(() => import('./n8n-canvas'));
const numberLike = /^[-+(]?[$€£¥]?\s?\d[\d,.\s]*%?\)?(?:\s?[$€£¥]|\s?[A-Z]{3})?$/;

import { useTranslation } from 'react-i18next';
import i18n from '../lib/i18n';
import { PreviewLoading, PreviewUnavailable } from './attachment-status';
import './artifact-preview.css';
import './artifact-drawer.css';
export { PreviewLoading, PreviewUnavailable };

function SpreadsheetLink({ href }: { href: string }) {
  const { t } = useTranslation('common');
  const url = new URL(href);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const target = url.href;
  return (
    <Tooltip content={target}>
      <a
        className="attachment-table-link"
        href={target}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t('attachmentData.openHost', { host: url.hostname })}
      >
        {url.hostname}
        <ExternalLink size={16} aria-hidden="true" />
      </a>
    </Tooltip>
  );
}

function SpreadsheetCell({ value }: { value: string }) {
  const parts = value.split(/[;\n]\s*(?=https?:\/\/)/i);
  if (parts.length > 1) {
    if (parts.length > 8) return value;
    const links = parts.map((part) => safeMessageLink(part.trim(), window.location.origin));
    if (links.some((link) => link?.kind !== 'external')) return value;
    return (
      <span className="attachment-table-links">
        {links.map((link, index) => (
          <SpreadsheetLink href={link!.href} key={`${link!.href}:${index}`} />
        ))}
      </span>
    );
  }
  const link = safeMessageLink(value, window.location.origin);
  if (link?.kind !== 'external') return value;
  return <SpreadsheetLink href={link.href} />;
}

function parseCsv(text: string, delimiter: string) {
  const rows: string[][] = [];
  const readOnlyCells = new Set<string>();
  let row: string[] = [];
  let cell = '';
  let cellTruncated = false;
  let quoted = false;
  let cellStarted = false;
  let total = 0;
  let rowColumns = 0;
  let columns = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      cellStarted = true;
      if (quoted && text[index + 1] === '"') {
        if (cell.length < previewCellLength) cell += '"';
        else cellTruncated = true;
        index += 1;
      } else if (!cell || quoted) quoted = !quoted;
      else if (cell.length < previewCellLength) cell += char;
      else cellTruncated = true;
    } else if (!quoted && (char === delimiter || char === '\n' || char === '\r')) {
      if (row.length < previewColumns) {
        if (cellTruncated && rows.length < previewRows)
          readOnlyCells.add(`${rows.length}:${row.length}`);
        row.push(cell);
      }
      rowColumns += 1;
      cell = '';
      cellTruncated = false;
      cellStarted = false;
      if (char !== delimiter) {
        total += 1;
        if (rowColumns > columns) columns = rowColumns;
        rowColumns = 0;
        if (rows.length < previewRows) rows.push(row);
        row = [];
        if (char === '\r' && text[index + 1] === '\n') index += 1;
      }
    } else {
      cellStarted = true;
      if (cell.length < previewCellLength) cell += char;
      else cellTruncated = true;
    }
  }
  if (quoted) throw new Error(i18n.t('attachmentData.invalidCsv'));
  if (row.length || cellStarted) {
    total += 1;
    rowColumns += 1;
    if (rowColumns > columns) columns = rowColumns;
    if (rows.length < previewRows) {
      if (cellTruncated && row.length < previewColumns)
        readOnlyCells.add(`${rows.length}:${row.length}`);
      rows.push([...row, cell].slice(0, previewColumns));
    }
  }
  return { rows, total, columns, readOnlyCells };
}

function columnName(index: number) {
  let value = index + 1;
  let label = '';
  while (value > 0) {
    value -= 1;
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26);
  }
  return label;
}

function SheetView({
  sheets,
  onDetail,
  active = true,
  editable = false,
  onSave,
}: {
  sheets: Sheet[];
  onDetail(detail: string): void;
  active?: boolean;
  editable?: boolean;
  onSave?(
    edits: ReadonlyMap<string, string>,
    addedRows: ReadonlyMap<number, number>,
    addedCols: ReadonlyMap<number, number>,
  ): Promise<void>;
}) {
  const { t } = useTranslation('common');
  const tabsId = useId();
  const [selected, setSelected] = useState(0);
  const [edits, setEdits] = useState<Map<string, string>>(() => new Map());
  const [addedRows, setAddedRows] = useState<Map<number, number>>(() => new Map());
  const [addedCols, setAddedCols] = useState<Map<number, number>>(() => new Map());
  const [editing, setEditing] = useState<{ row: number; col: number; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  useEffect(() => {
    setSelected((current) => (current < sheets.length ? current : 0));
    setEdits(new Map());
    setAddedRows(new Map());
    setAddedCols(new Map());
    setEditing(null);
    setSaveError('');
  }, [sheets]);
  const multiple = sheets.length > 1;
  const sheet = sheets[selected] ?? sheets[0];
  const extraRows = addedRows.get(selected) ?? 0;
  const extraCols = addedCols.get(selected) ?? 0;
  const baseWidth = Math.max(0, ...sheet.rows.map((row) => row.length));
  const appendedColStart = Math.max(sheet.columns, baseWidth);
  const colIndices = [
    ...Array.from({ length: baseWidth }, (_, index) => index),
    ...Array.from({ length: extraCols }, (_, index) => appendedColStart + index),
  ];
  const width = colIndices.length;
  const cellValue = (rawRow: number, rawCol: number) => {
    const key = cellKey(selected, rawRow, rawCol);
    return edits.has(key) ? edits.get(key)! : (sheet.rows[rawRow]?.[rawCol] ?? '');
  };
  const originalEditValue = (rawRow: number, rawCol: number) =>
    sheet.editRows?.[rawRow]?.[rawCol] ?? sheet.rows[rawRow]?.[rawCol] ?? '';
  const editCellValue = (rawRow: number, rawCol: number) => {
    const key = cellKey(selected, rawRow, rawCol);
    return edits.has(key) ? edits.get(key)! : originalEditValue(rawRow, rawCol);
  };
  const isCellReadOnly = (rawRow: number, rawCol: number) =>
    Boolean(sheet.readOnlyCells?.has(`${rawRow}:${rawCol}`));
  const headings = colIndices.map((rawCol) =>
    sheet.header ? cellValue(0, rawCol) || columnName(rawCol) : columnName(rawCol),
  );
  const baseRows = (sheet.header ? sheet.rows.slice(1) : sheet.rows).slice(0, 200);
  const appendedStart = Math.max(sheet.total, sheet.rows.length);
  const rowIndices = [
    ...baseRows.map((_, index) => (sheet.header ? index + 1 : index)),
    ...Array.from({ length: extraRows }, (_, index) => appendedStart + index),
  ];
  const total = Math.max(0, (sheet.header ? sheet.total - 1 : sheet.total) + extraRows);
  const totalColumns = Math.max(sheet.columns + extraCols, width);
  const numeric = colIndices.map((rawCol) => {
    const values = rowIndices.map((rawRow) => cellValue(rawRow, rawCol).trim()).filter(Boolean);
    return (
      values.length > 0 &&
      values.filter((value) => numberLike.test(value)).length >= values.length * 0.8
    );
  });
  const extraRowTotal = [...addedRows.values()].reduce((sum, count) => sum + count, 0);
  const extraColTotal = [...addedCols.values()].reduce((sum, count) => sum + count, 0);
  const activeDirty =
    editing !== null &&
    editing.value !== originalEditValue(editing.row, editing.col) &&
    !edits.has(cellKey(selected, editing.row, editing.col));
  const dirtyCount = edits.size + extraRowTotal + extraColTotal + (activeDirty ? 1 : 0);
  useEffect(() => {
    if (!active) return;
    onDetail(
      `${formatNumber(total)} ${total === 1 ? 'row' : 'rows'} · ${formatNumber(totalColumns)} ${totalColumns === 1 ? 'column' : 'columns'}`,
    );
  }, [active, onDetail, total, totalColumns]);
  const commitEdit = (rawRow: number, col: number, value: string) => {
    const original = originalEditValue(rawRow, col);
    const key = cellKey(selected, rawRow, col);
    setEdits((previous) => {
      const next = new Map(previous);
      if (value === original) next.delete(key);
      else next.set(key, value);
      return next;
    });
  };
  const startEdit = (rawRow: number, col: number) => {
    if (!editable || saving || isCellReadOnly(rawRow, col)) return;
    setEditing({ row: rawRow, col, value: editCellValue(rawRow, col) });
  };
  const finishEdit = (
    current: { row: number; col: number; value: string },
    move?: 'down' | 'next' | 'prev',
  ) => {
    commitEdit(current.row, current.col, current.value);
    if (!move) {
      setEditing(null);
      return;
    }
    if (move === 'down') {
      const position = sheet.header && current.row === 0 ? -1 : rowIndices.indexOf(current.row);
      const nextRow = rowIndices[position + 1];
      if (nextRow !== undefined && !isCellReadOnly(nextRow, current.col))
        setEditing({ row: nextRow, col: current.col, value: editCellValue(nextRow, current.col) });
      else setEditing(null);
      return;
    }
    const colPos = colIndices.indexOf(current.col);
    const nextCol = colIndices[colPos + (move === 'next' ? 1 : -1)];
    if (nextCol !== undefined && !isCellReadOnly(current.row, nextCol))
      setEditing({ row: current.row, col: nextCol, value: editCellValue(current.row, nextCol) });
    else setEditing(null);
  };
  const addRow = () => {
    const nextRawRow = appendedStart + extraRows;
    setAddedRows((previous) => {
      const next = new Map(previous);
      next.set(selected, (next.get(selected) ?? 0) + 1);
      return next;
    });
    if (width === 0) {
      setAddedCols((previous) => {
        const next = new Map(previous);
        next.set(selected, (next.get(selected) ?? 0) + 1);
        return next;
      });
    }
    setEditing({ row: nextRawRow, col: colIndices[0] ?? 0, value: '' });
  };
  const addColumn = () => {
    const nextCol = appendedColStart + extraCols;
    setAddedCols((previous) => {
      const next = new Map(previous);
      next.set(selected, (next.get(selected) ?? 0) + 1);
      return next;
    });
    if (sheet.header) setEditing({ row: 0, col: nextCol, value: '' });
  };
  const discard = () => {
    setEdits(new Map());
    setAddedRows(new Map());
    setAddedCols(new Map());
    setEditing(null);
    setSaveError('');
  };
  const save = async () => {
    if (!onSave || saving || !dirtyCount) return;
    let finalEdits = edits;
    if (editing) {
      const original = originalEditValue(editing.row, editing.col);
      const key = cellKey(selected, editing.row, editing.col);
      finalEdits = new Map(edits);
      if (editing.value === original) finalEdits.delete(key);
      else finalEdits.set(key, editing.value);
      setEdits(finalEdits);
      setEditing(null);
    }
    setSaving(true);
    setSaveError('');
    try {
      await onSave(finalEdits, addedRows, addedCols);
      discard();
    } catch (cause) {
      setSaveError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };
  const renderInput = (current: { row: number; col: number; value: string }, isNumber: boolean) => {
    const multiline = current.value.includes('\n') || current.value.includes('\r');
    const shared = {
      className: `artifact-sheet-input${isNumber ? ' is-number' : ''}${multiline ? ' is-multiline' : ''}`,
      value: current.value,
      autoFocus: true,
      'aria-label': t('attachmentData.cellAria', {
        row: current.row + 1,
        column: columnName(current.col),
      }),
      onBlur: () => finishEdit(current),
    };
    if (multiline) {
      return (
        <textarea
          {...shared}
          rows={Math.min(6, current.value.split('\n').length)}
          onChange={(event) =>
            setEditing((previous) => (previous ? { ...previous, value: event.target.value } : null))
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setEditing(null);
            } else if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              finishEdit(current, 'down');
            } else if (event.key === 'Tab') {
              event.preventDefault();
              finishEdit(current, event.shiftKey ? 'prev' : 'next');
            }
          }}
        />
      );
    }
    return (
      <input
        {...shared}
        type="text"
        onChange={(event) =>
          setEditing((previous) => (previous ? { ...previous, value: event.target.value } : null))
        }
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setEditing(null);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            finishEdit(current, 'down');
          } else if (event.key === 'Tab') {
            event.preventDefault();
            finishEdit(current, event.shiftKey ? 'prev' : 'next');
          }
        }}
      />
    );
  };
  return (
    <div className={`artifact-sheet${editable ? ' is-editable' : ''}`}>
      {editable && (
        <div className="artifact-sheet-toolbar">
          <div className="artifact-sheet-toolbar-group">
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={addRow}>
              <Plus size={14} />
              {t('attachmentData.row')}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={addColumn}>
              <Plus size={14} />
              {t('attachmentData.column')}
            </Button>
            {dirtyCount > 0 && (
              <span className="artifact-sheet-dirty" role="status">
                {t('attachmentData.changes', { count: dirtyCount })}
              </span>
            )}
          </div>
          {dirtyCount > 0 && (
            <div className="artifact-sheet-toolbar-group">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={discard}>
                {t('settings:dialog.discard')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={saving}
                onClick={() => void save()}
              >
                {saving ? t('settings:dialog.saving') : t('attachmentData.saveVersion')}
              </Button>
            </div>
          )}
        </div>
      )}
      {saveError && (
        <p className="artifact-sheet-error" role="status">
          {saveError}
        </p>
      )}
      {width ? (
        <div
          className="artifact-sheet-scroll"
          id={`${tabsId}-content`}
          role={multiple ? 'tabpanel' : 'region'}
          aria-label={multiple ? undefined : sheet.name}
          aria-labelledby={multiple ? `${tabsId}-${selected}` : undefined}
          tabIndex={0}
          data-artifact-scroll=""
        >
          <table>
            <thead>
              <tr>
                <th aria-label={t('attachmentData.rowNumber')} />
                {colIndices.map((rawCol, index) => {
                  const heading = headings[index];
                  const canEdit = editable && sheet.header && !isCellReadOnly(0, rawCol);
                  const activeCell = canEdit && editing?.row === 0 && editing.col === rawCol;
                  const modified = sheet.header && edits.has(cellKey(selected, 0, rawCol));
                  return (
                    <th
                      key={rawCol}
                      scope="col"
                      className={
                        [
                          numeric[index] ? 'is-number' : '',
                          canEdit ? 'is-editable-cell' : '',
                          activeCell ? 'is-editing' : '',
                          modified ? 'is-modified' : '',
                        ]
                          .filter(Boolean)
                          .join(' ') || undefined
                      }
                      onClick={canEdit && !activeCell ? () => startEdit(0, rawCol) : undefined}
                    >
                      {activeCell ? renderInput(editing, numeric[index]) : heading}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rowIndices.map((rawRow) => (
                <tr key={rawRow}>
                  <th scope="row">{sheet.header ? rawRow : rawRow + 1}</th>
                  {colIndices.map((rawCol, column) => {
                    const value = cellValue(rawRow, rawCol);
                    const canEdit = editable && !isCellReadOnly(rawRow, rawCol);
                    const activeCell = editing?.row === rawRow && editing.col === rawCol;
                    const modified = edits.has(cellKey(selected, rawRow, rawCol));
                    const serverValue = sheet.rows[rawRow]?.[rawCol] ?? '';
                    const cell = (
                      <td
                        key={rawCol}
                        className={
                          [
                            numeric[column] ? 'is-number' : '',
                            canEdit ? 'is-editable-cell' : '',
                            activeCell ? 'is-editing' : '',
                            modified ? 'is-modified' : '',
                          ]
                            .filter(Boolean)
                            .join(' ') || undefined
                        }
                        onClick={
                          canEdit && !activeCell
                            ? (event) => {
                                if ((event.target as HTMLElement).closest('a')) return;
                                startEdit(rawRow, rawCol);
                              }
                            : undefined
                        }
                      >
                        {activeCell ? (
                          renderInput(editing, numeric[column])
                        ) : modified ? (
                          value
                        ) : (
                          <SpreadsheetCell value={serverValue} />
                        )}
                      </td>
                    );
                    return !activeCell && value.length > 40 ? (
                      <Tooltip key={rawCol} content={value}>
                        {cell}
                      </Tooltip>
                    ) : (
                      cell
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {total > rowIndices.length && (
            <p className="artifact-sheet-limit">Showing the first {baseRows.length} rows.</p>
          )}
        </div>
      ) : (
        <div
          className="artifact-empty"
          id={`${tabsId}-content`}
          role={multiple ? 'tabpanel' : undefined}
          aria-labelledby={multiple ? `${tabsId}-${selected}` : undefined}
          tabIndex={multiple ? 0 : undefined}
        >
          <span role="status">{t('attachmentData.sheetEmpty')}</span>
        </div>
      )}
      {multiple && (
        <Tabs
          id={tabsId}
          panelId={`${tabsId}-content`}
          className="artifact-sheet-tabs"
          size="compact"
          label={t('attachmentData.sheets')}
          value={String(selected)}
          items={sheets.map((item, index) => ({ value: String(index), label: item.name }))}
          onValueChange={(value) => {
            setEditing(null);
            setSelected(Number(value));
          }}
        />
      )}
    </div>
  );
}

async function readWorkbook(buffer: ArrayBuffer): Promise<Sheet[]> {
  const { read, utils } = await import('@e965/xlsx');
  const workbook = read(buffer, {
    type: 'array',
    cellText: true,
    cellFormula: true,
    cellNF: true,
    sheetRows: previewRows,
  });
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);
  return workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    const range = sheet['!ref'] ? utils.decode_range(sheet['!ref']) : null;
    const whole = sheet['!fullref'] ? utils.decode_range(sheet['!fullref']) : range;
    if (
      range &&
      (!Number.isFinite(range.e.r) || !Number.isFinite(range.e.c) || range.e.r < 0 || range.e.c < 0)
    )
      throw new Error(i18n.t('attachmentData.invalidRange'));
    const readOnlyCells = new Set<string>();
    const editRows: (string | undefined)[][] = [];
    const maxRow = range ? Math.min(range.e.r, previewRows - 1) : -1;
    const maxCol = range ? Math.min(range.e.c, previewColumns - 1) : -1;
    const rows = range
      ? (
          utils.sheet_to_json(sheet, {
            header: 1,
            raw: false,
            defval: '',
            blankrows: true,
            range: {
              s: { r: 0, c: 0 },
              e: { r: maxRow, c: maxCol },
            },
          }) as unknown[][]
        )
          .slice(0, previewRows)
          .map((row, r) => {
            const editRow: (string | undefined)[] = [];
            editRows.push(editRow);
            return row.slice(0, previewColumns).map((cell, c) => {
              const rawCell = sheet[utils.encode_cell({ r, c })] as
                { t?: string; v?: unknown; w?: string; f?: string; z?: unknown } | undefined;
              const formatted = String(cell ?? '');
              if (formatted.length > previewCellLength || rawCell?.f) {
                readOnlyCells.add(`${r}:${c}`);
              } else if (rawCell?.t === 'n' && typeof rawCell.v === 'number') {
                editRow[c] = isDateNumberFormat(rawCell.z)
                  ? formatExcelDate(rawCell.v, rawCell.z, date1904)
                  : String(rawCell.v);
              } else if (rawCell?.t === 'd' && rawCell.v instanceof Date) {
                editRow[c] = formatExcelDate(rawCell.v, rawCell.z, date1904);
              } else if (rawCell?.t === 'b' && rawCell.v !== undefined) {
                editRow[c] = rawCell.v ? 'TRUE' : 'FALSE';
              } else if (typeof rawCell?.v === 'string' && rawCell.v.length > previewCellLength) {
                readOnlyCells.add(`${r}:${c}`);
              }
              return formatted.slice(0, previewCellLength);
            });
          })
      : [];
    const [first = [], ...rest] = rows;
    const header =
      first.filter(Boolean).length >= 2 &&
      first.every((cell) => !cell || !numberLike.test(cell.trim())) &&
      rest.some((row) => row.some((cell, index) => first[index] && numberLike.test(cell.trim())));
    return {
      name,
      header,
      total: whole ? whole.e.r + 1 : 0,
      columns: whole ? whole.e.c + 1 : 0,
      rows,
      editRows,
      readOnlyCells,
    };
  });
}

type Entry = { path: string; parts: string[]; folder: boolean; size: number };

async function readArchive(buffer: ArrayBuffer) {
  const { unzipSync } = await import('fflate');
  const files: Entry[] = [];
  const entry = (path: string, folder: boolean, size: number) => ({
    path,
    parts: path.replace(/\/$/, '').split('/', 32),
    folder,
    size,
  });
  unzipSync(new Uint8Array(buffer), {
    filter: (file) => {
      if (files.length < 5_000 && !/(?:^|\/)(?:__MACOSX\/|\.DS_Store$)/.test(file.name))
        files.push(entry(file.name, file.name.endsWith('/'), file.originalSize));
      return false;
    },
  });
  const paths = new Set(files.map((file) => file.path));
  for (const file of files.slice()) {
    let prefix = '';
    for (const part of file.parts.slice(0, -1)) {
      prefix += `${part}/`;
      if (paths.has(prefix) || files.length >= 10_000) continue;
      paths.add(prefix);
      files.push(entry(prefix, true, 0));
    }
  }
  return files.sort((a, b) => {
    const left = a.parts;
    const right = b.parts;
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      if (left[index] === right[index]) continue;
      const leftFolder = index < left.length - 1 || a.folder;
      const rightFolder = index < right.length - 1 || b.folder;
      if (leftFolder !== rightFolder) return leftFolder ? -1 : 1;
      return left[index].localeCompare(right[index], undefined, { numeric: true });
    }
    return left.length - right.length;
  });
}

function ArchiveView({ entries }: { entries: Entry[] }) {
  return (
    <div className="artifact-archive" tabIndex={0} data-artifact-scroll="">
      <ul>
        {entries.map((entry) => {
          const parts = entry.parts;
          const name = parts[parts.length - 1];
          return (
            <li key={entry.path} style={{ paddingLeft: `${12 + (parts.length - 1) * 20}px` }}>
              {entry.folder ? (
                <Folder size={16} aria-hidden="true" />
              ) : (
                <FileGlyph name={name} mimeType="" />
              )}
              <span className="artifact-archive-name">{name}</span>
              {!entry.folder && (
                <span className="artifact-archive-size">{fileSize(entry.size)}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MarkdownView({ text }: { text: string }) {
  return (
    <div className="artifact-prose" tabIndex={0} data-artifact-scroll="">
      <article>
        <Markdown
          remarkPlugins={[remarkGfm, remarkLinkDestinations]}
          skipHtml
          components={{
            a: ({ href, children }) => {
              const link = safeMessageLink(href ?? '', window.location.origin);
              return link ? (
                <a href={link.href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ) : (
                <span>{children}</span>
              );
            },
            img: ({ alt }) => <span>{alt || 'Image'}</span>,
            pre: ({ children }) => {
              const code = children as ReactElement<{ className?: string; children?: ReactNode }>;
              const language = /language-([\w+-]+)/.exec(code?.props?.className ?? '')?.[1];
              return (
                <CodeView
                  text={String(code?.props?.children ?? '')}
                  language={language ? codeLanguage(language) : null}
                  numbers={false}
                />
              );
            },
            table: ({ children }) => (
              <div className="artifact-prose-table">
                <table>{children}</table>
              </div>
            ),
          }}
        >
          {text}
        </Markdown>
      </article>
    </div>
  );
}

function DocumentView({
  buffer,
  name,
  stage,
  onDetail,
  onError,
}: {
  buffer: ArrayBuffer;
  name: string;
  stage: string;
  onDetail(detail: string): void;
  onError(): void;
}) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void documentHtml(buffer)
      .then(({ html, words }) => {
        if (!active) return;
        setHtml(html);
        onDetail(`${formatNumber(words)} ${words === 1 ? 'word' : 'words'}`);
      })
      .catch(() => {
        if (active) onError();
      });
    return () => {
      active = false;
    };
  }, [buffer, onDetail, onError]);
  const page = useMemo(() => (html === null ? null : documentFrame(html, stage)), [html, stage]);
  return page === null ? (
    <PreviewLoading />
  ) : (
    <SandboxedFrame html={page} title={name} onLeave={onError} />
  );
}

export default function AttachmentData({
  item,
  kind,
  mode,
  stage,
  thumbnail = false,
  onDetail,
  onSaved,
}: {
  item: ImagePreview;
  kind: DataKind;
  mode: 'preview' | 'code';
  stage: string;
  thumbnail?: boolean;
  onDetail(detail: string): void;
  onSaved?(artifact: Artifact): void;
}) {
  const { t } = useTranslation('common');
  const [buffer, setBuffer] = useState<ArrayBuffer | null>(null);
  const [content, setContent] = useState<
    | { kind: 'text'; text: string; utf8: boolean }
    | { kind: 'sheets'; sheets: Sheet[]; editable: boolean }
    | { kind: 'archive'; entries: Entry[] }
    | null
  >(null);
  const [error, setError] = useState(false);
  const [left, setLeft] = useState(false);
  const fail = useCallback(() => setError(true), []);
  useEffect(() => {
    const controller = new AbortController();
    setBuffer(null);
    setContent(null);
    setError(false);
    setLeft(false);
    if (item.size > limits[kind]) {
      setError(true);
      return () => controller.abort();
    }
    void (async () => {
      try {
        const response = await fetch(item.url, {
          signal: controller.signal,
          credentials: 'same-origin',
        });
        if (!response.ok) throw new Error(i18n.t('attachmentData.fileUnavailable'));
        const data = await response.arrayBuffer();
        if (data.byteLength > limits[kind]) throw new Error(i18n.t('attachmentData.fileTooLarge'));
        if (
          ['spreadsheet', 'document', 'presentation'].includes(kind) &&
          (await expandedSize(data)) > expandedBytes
        )
          throw new Error(i18n.t('attachmentData.fileTooLarge'));
        const next =
          kind === 'spreadsheet'
            ? {
                kind: 'sheets' as const,
                sheets: await readWorkbook(data),
                editable: !(await hasUnsupportedXlsxParts(data)),
              }
            : kind === 'archive'
              ? { kind: 'archive' as const, entries: await readArchive(data) }
              : kind === 'document' || kind === 'presentation'
                ? null
                : {
                    kind: 'text' as const,
                    text: new TextDecoder().decode(data),
                    utf8: isValidUtf8(data),
                  };
        if (controller.signal.aborted) return;
        setBuffer(data);
        setContent(next);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    })();
    return () => controller.abort();
  }, [item.url, item.size, kind]);
  const text = content?.kind === 'text' ? content.text : null;
  const csv = useMemo(() => {
    if (kind !== 'csv' || text === null) return null;
    try {
      const { rows, total, columns, readOnlyCells } = parseCsv(
        text,
        csvDelimiter(text, item.name, item.mimeType ?? ''),
      );
      return [
        {
          name: item.name,
          rows,
          readOnlyCells,
          header: true,
          total,
          columns,
        },
      ];
    } catch {
      return null;
    }
  }, [kind, text, item.name, item.mimeType]);
  const language = kind === 'html' ? 'html' : codeLanguage(item.name);
  const source = useMemo(
    () =>
      text !== null && language === 'json' && !/\.(?:jsonl|ndjson)$/i.test(item.name)
        ? formatJson(text)
        : text,
    [text, language, item.name],
  );
  useEffect(() => {
    if (content?.kind === 'archive') {
      const files = content.entries.filter((entry) => !entry.folder);
      onDetail(`${formatNumber(files.length)} ${files.length === 1 ? 'file' : 'files'}`);
    } else if (source !== null && (kind === 'text' || mode === 'code')) {
      const lines = source.replace(/\r?\n$/, '').split('\n').length;
      onDetail(`${formatNumber(lines)} ${lines === 1 ? 'line' : 'lines'}`);
    } else if (source !== null && kind === 'markdown') {
      const words = source.split(/\s+/).filter(Boolean).length;
      onDetail(`${formatNumber(words)} ${words === 1 ? 'word' : 'words'}`);
    } else if (kind === 'html') onDetail('');
  }, [content, source, kind, mode, onDetail]);
  const frame = useMemo(
    () => (kind === 'html' && text !== null ? sandboxedDocument(text, escapeForwarder) : null),
    [kind, text],
  );
  const sheetEditable =
    !thumbnail &&
    Boolean(onSaved) &&
    ownedArtifactUrl(item.url) &&
    isEditableSheet(kind, item.name, item.mimeType ?? '') &&
    (content?.kind === 'sheets'
      ? content.editable
      : content?.kind === 'text'
        ? content.utf8
        : false);
  const handleSheetSave = useCallback(
    async (
      edits: ReadonlyMap<string, string>,
      addedRows: ReadonlyMap<number, number>,
      addedCols: ReadonlyMap<number, number>,
    ) => {
      const hasBom =
        buffer !== null &&
        buffer.byteLength >= 3 &&
        new Uint8Array(buffer, 0, 3).every((byte, index) => byte === [0xef, 0xbb, 0xbf][index]);
      const bytes =
        kind === 'csv' && text !== null
          ? applyCsvEdits(
              text,
              item.name,
              item.mimeType ?? '',
              edits,
              addedRows.get(0) ?? 0,
              addedCols.get(0) ?? 0,
              hasBom,
            )
          : buffer
            ? await applyWorkbookEdits(buffer, edits, addedRows, addedCols)
            : null;
      if (!bytes) throw new Error(i18n.t('attachmentData.notReadyToSave'));
      const saved = await saveEditedArtifact(item.id, item.name, item.mimeType ?? '', bytes);
      onSaved?.(saved);
    },
    [kind, text, buffer, item.id, item.name, item.mimeType, onSaved],
  );
  if (error || left || (kind === 'csv' && text !== null && !csv && mode === 'preview'))
    return (
      <PreviewUnavailable
        item={item}
        message={
          left
            ? t('attachmentData.linkBlocked')
            : item.size > limits[kind]
              ? t('attachmentData.tooLarge')
              : undefined
        }
      />
    );
  if (!buffer) return <PreviewLoading />;
  if (kind === 'document')
    return (
      <DocumentView
        buffer={buffer}
        name={item.name}
        stage={stage}
        onDetail={onDetail}
        onError={fail}
      />
    );
  if (kind === 'presentation')
    return <SlidesView buffer={buffer} onDetail={onDetail} onError={fail} />;
  if (content?.kind === 'sheets')
    return (
      <SheetView
        sheets={content.sheets}
        onDetail={onDetail}
        editable={sheetEditable}
        onSave={sheetEditable ? handleSheetSave : undefined}
      />
    );
  if (content?.kind === 'archive')
    return content.entries.length ? (
      <ArchiveView entries={content.entries} />
    ) : (
      <PreviewUnavailable item={item} message={i18n.t('attachmentData.archiveEmpty')} />
    );
  if (source === null) return <PreviewLoading />;
  if (!source.trim())
    return (
      <div className="artifact-empty" role="status">
        <FileText size={32} aria-hidden="true" />
        This file is empty.
      </div>
    );
  if (kind === 'n8n-workflow' && mode === 'preview')
    return (
      <Suspense fallback={<PreviewLoading />}>
        <WorkflowCanvas
          text={source}
          onDetail={onDetail}
          fallback={<PreviewUnavailable item={item} />}
        />
      </Suspense>
    );
  if (csv && (mode === 'preview' || mode === 'code'))
    return (
      <>
        {mode === 'code' && <CodeView text={source} language={null} wrap={false} />}
        <div hidden={mode === 'code'} style={mode === 'code' ? undefined : { display: 'contents' }}>
          <SheetView
            sheets={csv}
            active={mode === 'preview'}
            onDetail={onDetail}
            editable={sheetEditable}
            onSave={sheetEditable ? handleSheetSave : undefined}
          />
        </div>
      </>
    );
  if (mode === 'code' || kind === 'text')
    return (
      <CodeView
        text={source}
        language={kind === 'markdown' || kind === 'csv' ? null : language}
        wrap={kind === 'markdown' || (kind === 'text' && !language)}
      />
    );
  if (kind === 'markdown') return <MarkdownView text={source} />;
  if (kind === 'html' && frame)
    return (
      <SandboxedFrame
        html={frame}
        title={item.name}
        scripts={!thumbnail}
        onLeave={() => setLeft(true)}
      />
    );
  return <PreviewUnavailable item={item} />;
}
