import {
  SAMPLE_WATER_SURVEY_SCHEMA,
  computeSchemaHash,
  flattenSubmissionForExport,
  isNodeRelevant,
  validateSubmissionPayload,
  type FieldType,
  type FormNode,
  type FormSchema,
  type Locale,
  type SubmissionPayload,
} from '@compago/schema-engine';
import { DndContext, closestCenter, type DragEndEvent } from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useMemo, useRef, useState } from 'react';

type ActiveView = 'builder' | 'submissions' | 'exports';

interface MockSubmissionRow {
  id: string;
  agentName: string;
  capturedAt: string;
  syncSeq: number;
  revision: number;
  status: 'submitted' | 'needs_review' | 'approved';
  rawPayload: SubmissionPayload;
  currentPayload: SubmissionPayload;
}

const INITIAL_SUBMISSIONS: MockSubmissionRow[] = [
  {
    id: 'a4b10c9e-1f42-4b66-b89e-10f0d5a42001',
    agentName: 'Nadia M. (Littoral)',
    capturedAt: '2026-12-30T10:14:00Z',
    syncSeq: 1042,
    revision: 2,
    status: 'needs_review',
    rawPayload: {
      region_code: 'LT',
      village_name: 'Bonaberi',
      is_functional: 'no',
      downtime_days: 14,
      gps_location: { lat: 4.0712, lon: 9.6731, accuracy: 7 },
      water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
    },
    currentPayload: {
      region_code: 'LT',
      village_name: 'Bonaberi-Centre',
      is_functional: 'no',
      downtime_days: 18,
      gps_location: { lat: 4.0712, lon: 9.6731, accuracy: 7 },
      water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
    },
  },
  {
    id: 'c812ff02-409e-4c11-a210-89b2d92b7712',
    agentName: 'Jean-Paul T. (Centre)',
    capturedAt: '2026-12-30T11:45:00Z',
    syncSeq: 1043,
    revision: 1,
    status: 'approved',
    rawPayload: {
      region_code: 'CE',
      village_name: 'Mbalmayo',
      is_functional: 'yes',
      gps_location: { lat: 3.5162, lon: 11.5008, accuracy: 5 },
      water_outlets: [
        { flow_liters_per_min: 14.5, outlet_condition: 'good' },
        { flow_liters_per_min: 4.2, outlet_condition: 'leaking' },
      ],
    },
    currentPayload: {
      region_code: 'CE',
      village_name: 'Mbalmayo',
      is_functional: 'yes',
      gps_location: { lat: 3.5162, lon: 11.5008, accuracy: 5 },
      water_outlets: [
        { flow_liters_per_min: 14.5, outlet_condition: 'good' },
        { flow_liters_per_min: 4.2, outlet_condition: 'leaking' },
      ],
    },
  },
];

function SortableFieldCard({
  node,
  locale,
  selected,
  onSelect,
  onRemove,
}: {
  node: FormNode;
  locale: Locale;
  selected: boolean;
  onSelect: () => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: node.id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div ref={setNodeRef} style={style} className="field-card" data-selected={selected}>
      <div className="field-meta">
        <span className="field-title">{node.label[locale] ?? node.label.en}</span>
        <span className="field-key">
          {node.fieldId} · {node.type}
          {'required' in node && node.required ? ' · required' : ''}
        </span>
      </div>
      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
        <button type="button" className="btn btn-sm" onClick={onSelect}>
          Edit
        </button>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={`Remove ${node.fieldId}`}
          onClick={onRemove}
        >
          Remove
        </button>
        <button
          type="button"
          className="drag-handle"
          aria-label={`Reorder ${node.fieldId}`}
          {...attributes}
          {...listeners}
        >
          ::
        </button>
      </div>
    </div>
  );
}

const PALETTE_ITEMS: Array<{ type: FieldType; labelEn: string; labelFr: string }> = [
  { type: 'text', labelEn: 'Text Question', labelFr: 'Question texte' },
  { type: 'integer', labelEn: 'Whole Number', labelFr: 'Nombre entier' },
  { type: 'select_one', labelEn: 'Single Choice', labelFr: 'Choix unique' },
  { type: 'geopoint', labelEn: 'GPS Coordinates', labelFr: 'Point GPS' },
  { type: 'image', labelEn: 'Site Photo (2G Compressed)', labelFr: 'Photo (compressée 2G)' },
  { type: 'repeat_group', labelEn: 'Repeat Group', labelFr: 'Groupe répétable' },
];

export function App() {
  const [view, setView] = useState<ActiveView>('builder');
  const [locale, setLocale] = useState<Locale>('en');
  const [schema, setSchema] = useState<FormSchema>(SAMPLE_WATER_SURVEY_SCHEMA);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    SAMPLE_WATER_SURVEY_SCHEMA.nodes[0]?.id ?? '',
  );
  const [previewPayload, setPreviewPayload] = useState<SubmissionPayload>({
    region_code: 'LT',
    village_name: 'Bonaberi',
    is_functional: 'no',
  });
  const [submissions, setSubmissions] = useState<MockSubmissionRow[]>(INITIAL_SUBMISSIONS);
  const [conflictRow, setConflictRow] = useState<MockSubmissionRow | null>(null);
  const [mergePickVillage, setMergePickVillage] = useState<'base' | 'yours' | 'latest'>('latest');
  const [exportUseLabels, setExportUseLabels] = useState(true);
  const conflictDialogRef = useRef<HTMLDialogElement>(null);

  const schemaHash = useMemo(() => computeSchemaHash(schema), [schema]);
  const previewValidation = useMemo(
    () => validateSubmissionPayload(schema, previewPayload),
    [schema, previewPayload],
  );
  const selectedNode = schema.nodes.find((n) => n.id === selectedNodeId);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setSchema((prev) => {
      const oldIndex = prev.nodes.findIndex((n) => n.id === active.id);
      const newIndex = prev.nodes.findIndex((n) => n.id === over.id);
      if (oldIndex < 0 || newIndex < 0) return prev;
      return { ...prev, nodes: arrayMove(prev.nodes, oldIndex, newIndex) };
    });
  };

  const addPaletteField = (type: FieldType, labelEn: string, labelFr: string) => {
    const suffix = Math.floor(Math.random() * 900 + 100);
    const id = `n_${type}_${suffix}`;
    const base = {
      id,
      fieldId: `${type}_${suffix}`,
      label: { en: labelEn, fr: labelFr },
    };

    const newNode: FormNode =
      type === 'repeat_group'
        ? {
            ...base,
            type: 'repeat_group',
            minRepeat: 1,
            children: [
              {
                id: `${id}_item`,
                fieldId: `item_label_${suffix}`,
                type: 'text',
                required: true,
                label: { en: 'Entry Name', fr: 'Nom de l’entrée' },
              },
            ],
          }
        : type === 'group'
          ? { ...base, type: 'group', children: [] }
          : type === 'select_one'
            ? {
                ...base,
                type: 'select_one',
                options: [
                  { value: 'opt_1', label: { en: 'Option 1', fr: 'Option 1' } },
                  { value: 'opt_2', label: { en: 'Option 2', fr: 'Option 2' } },
                ],
              }
            : { ...base, type, required: false };

    setSchema((prev) => ({ ...prev, nodes: [...prev.nodes, newNode] }));
    setSelectedNodeId(id);
  };

  const openConflictDialog = (row: MockSubmissionRow) => {
    setConflictRow(row);
    conflictDialogRef.current?.showModal();
  };

  const applyMergeResolution = () => {
    if (!conflictRow) return;
    const chosenVillage =
      mergePickVillage === 'base'
        ? conflictRow.rawPayload.village_name
        : mergePickVillage === 'yours'
          ? 'Bonaberi (Supervisor Review)'
          : conflictRow.currentPayload.village_name;

    setSubmissions((prev) =>
      prev.map((row) =>
        row.id === conflictRow.id
          ? {
              ...row,
              revision: row.revision + 1,
              status: 'approved',
              currentPayload: { ...row.currentPayload, village_name: chosenVillage },
            }
          : row,
      ),
    );
    conflictDialogRef.current?.close();
  };

  const sampleFlattenedExport = useMemo(() => {
    const first = submissions[1] ?? submissions[0];
    if (!first) return null;
    return flattenSubmissionForExport(schema, first.id, first.currentPayload, {
      locale,
      useLabels: exportUseLabels,
    });
  }, [schema, submissions, locale, exportUseLabels]);

  return (
    <>
      <header className="topbar">
        <a href="#main-content" className="skip-link visually-hidden">
          Skip to workspace
        </a>

        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            C
          </div>
          <div>
            <div className="brand-title">Compago Studio</div>
            <div className="brand-sub">Offline-first ODK/ODK-X platform for 2G/3G networks</div>
          </div>
        </div>

        <nav aria-label="Primary">
          <ul className="nav-tabs">
            <li>
              <button
                type="button"
                className="nav-tab-btn"
                aria-current={view === 'builder' ? 'page' : undefined}
                onClick={() => setView('builder')}
              >
                Form Builder
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-tab-btn"
                aria-current={view === 'submissions' ? 'page' : undefined}
                onClick={() => setView('submissions')}
              >
                Submissions &amp; Conflicts
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-tab-btn"
                aria-current={view === 'exports' ? 'page' : undefined}
                onClick={() => setView('exports')}
              >
                Exports Console
              </button>
            </li>
          </ul>
        </nav>

        <div className="locale-group" role="group" aria-label="Form display language">
          <button
            type="button"
            className={`btn btn-sm ${locale === 'en' ? 'btn-primary' : ''}`}
            aria-pressed={locale === 'en'}
            onClick={() => setLocale('en')}
          >
            EN
          </button>
          <button
            type="button"
            className={`btn btn-sm ${locale === 'fr' ? 'btn-primary' : ''}`}
            aria-pressed={locale === 'fr'}
            onClick={() => setLocale('fr')}
          >
            FR
          </button>
        </div>
      </header>

      <main id="main-content" className="workspace" tabIndex={-1}>
        {view === 'builder' && (
          <section aria-labelledby="builder-heading">
            <div className="page-header">
              <div>
                <h1 id="builder-heading">{schema.title[locale] ?? schema.title.en}</h1>
                <span className="field-hint">
                  Immutable version snapshot compiler · Form key: <code>{schema.formKey}</code>
                </span>
              </div>
              <span className="mono-badge" title="Canonical SHA-256 schema hash">
                sha256: {schemaHash.slice(0, 16)}…
              </span>
            </div>

            <div className="builder-grid">
              <aside className="panel" aria-label="Question Palette">
                <h2>Add Field</h2>
                <div className="palette-list">
                  {PALETTE_ITEMS.map((item) => (
                    <button
                      key={item.type}
                      type="button"
                      className="btn"
                      onClick={() => addPaletteField(item.type, item.labelEn, item.labelFr)}
                    >
                      + {locale === 'fr' ? item.labelFr : item.labelEn}
                    </button>
                  ))}
                </div>
              </aside>

              <section className="panel" aria-label="Form Canvas">
                <h2>Form Structure ({schema.nodes.length} nodes)</h2>
                <DndContext collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                  <SortableContext
                    items={schema.nodes.map((n) => n.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    {schema.nodes.map((node) => (
                      <SortableFieldCard
                        key={node.id}
                        node={node}
                        locale={locale}
                        selected={node.id === selectedNodeId}
                        onSelect={() => setSelectedNodeId(node.id)}
                        onRemove={() =>
                          setSchema((prev) => ({
                            ...prev,
                            nodes: prev.nodes.filter((n) => n.id !== node.id),
                          }))
                        }
                      />
                    ))}
                  </SortableContext>
                </DndContext>

                {selectedNode && (
                  <div style={{ marginBlockStart: '1.25rem', borderTop: '1px solid var(--border-hairline)', paddingTop: '1rem' }}>
                    <h2>Inspector: {selectedNode.fieldId}</h2>
                    <div className="form-group">
                      <label htmlFor="prop-label-en">English Label</label>
                      <input
                        id="prop-label-en"
                        type="text"
                        value={selectedNode.label.en}
                        onChange={(e) =>
                          setSchema((prev) => ({
                            ...prev,
                            nodes: prev.nodes.map((n) =>
                              n.id === selectedNode.id
                                ? { ...n, label: { ...n.label, en: e.target.value } }
                                : n,
                            ),
                          }))
                        }
                      />
                    </div>
                    <div className="form-group">
                      <label htmlFor="prop-label-fr">French Label (Cameroun FR)</label>
                      <input
                        id="prop-label-fr"
                        type="text"
                        value={selectedNode.label.fr ?? ''}
                        onChange={(e) =>
                          setSchema((prev) => ({
                            ...prev,
                            nodes: prev.nodes.map((n) =>
                              n.id === selectedNode.id
                                ? { ...n, label: { ...n.label, fr: e.target.value } }
                                : n,
                            ),
                          }))
                        }
                      />
                    </div>
                  </div>
                )}
              </section>

              <aside className="panel" aria-label="Live Schema Engine Preview">
                <h2>Live Runner Preview ({locale.toUpperCase()})</h2>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                  }}
                >
                  {schema.nodes.map((node) => {
                    if (!isNodeRelevant(node.relevant, previewPayload)) {
                      return null;
                    }
                    if (node.type === 'select_one' && node.options) {
                      return (
                        <div key={node.id} className="form-group">
                          <label htmlFor={`prev-${node.id}`}>
                            {node.label[locale] ?? node.label.en}
                          </label>
                          <select
                            id={`prev-${node.id}`}
                            value={String(previewPayload[node.fieldId] ?? '')}
                            onChange={(e) =>
                              setPreviewPayload((p) => ({ ...p, [node.fieldId]: e.target.value }))
                            }
                          >
                            <option value="">-- Select --</option>
                            {node.options.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label[locale] ?? opt.label.en}
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    }
                    if (node.type === 'text' || node.type === 'integer') {
                      const val = previewPayload[node.fieldId];
                      return (
                        <div key={node.id} className="form-group">
                          <label htmlFor={`prev-${node.id}`}>
                            {node.label[locale] ?? node.label.en}
                          </label>
                          <input
                            id={`prev-${node.id}`}
                            type="text"
                            inputMode={node.type === 'integer' ? 'numeric' : 'text'}
                            value={val !== undefined ? String(val) : ''}
                            onChange={(e) =>
                              setPreviewPayload((p) => ({
                                ...p,
                                [node.fieldId]:
                                  node.type === 'integer' && e.target.value !== ''
                                    ? Number(e.target.value)
                                    : e.target.value,
                              }))
                            }
                          />
                        </div>
                      );
                    }
                    return (
                      <div key={node.id} className="form-group">
                        <span className="field-hint">
                          [{node.type}] {node.label[locale] ?? node.label.en}
                        </span>
                      </div>
                    );
                  })}
                </form>

                <div aria-live="polite">
                  {previewValidation.valid ? (
                    <span className="status-pill status-pill--ok">Schema checks passed</span>
                  ) : (
                    <span className="status-pill status-pill--warn">
                      {previewValidation.issues.length} validation issue(s) pending
                    </span>
                  )}
                </div>
              </aside>
            </div>
          </section>
        )}

        {view === 'submissions' && (
          <section aria-labelledby="submissions-heading">
            <div className="page-header">
              <div>
                <h1 id="submissions-heading">Submissions &amp; Web Conflict Resolution</h1>
                <span className="field-hint">
                  Mobile captures stay immutable in <code>raw_payload</code>; supervisors edit and
                  resolve <code>409 REVISION_CONFLICT</code> merges here.
                </span>
              </div>
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-labelledby="submissions-table-caption"
              className="table-wrapper"
            >
              <table className="data-table">
                <caption id="submissions-table-caption">
                  Field Sync Ledger (Keyset Cursor Ordered by sync_seq)
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Submission ID</th>
                    <th scope="col">Field Agent</th>
                    <th scope="col">Village</th>
                    <th scope="col">Revision</th>
                    <th scope="col">Sync Seq</th>
                    <th scope="col">Status</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {submissions.map((row) => (
                    <tr key={row.id}>
                      <th scope="row">{row.id.slice(0, 8)}…</th>
                      <td data-label="Field Agent">{row.agentName}</td>
                      <td data-label="Village">{String(row.currentPayload.village_name ?? '')}</td>
                      <td data-label="Revision">v{row.revision}</td>
                      <td data-label="Sync Seq">{row.syncSeq}</td>
                      <td data-label="Status">
                        <span
                          className={`status-pill ${
                            row.status === 'approved' ? 'status-pill--ok' : 'status-pill--warn'
                          }`}
                        >
                          {row.status}
                        </span>
                      </td>
                      <td data-label="Action">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => openConflictDialog(row)}
                        >
                          Resolve 3-Way Merge
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {view === 'exports' && (
          <section aria-labelledby="exports-heading">
            <div className="page-header">
              <div>
                <h1 id="exports-heading">Async Exports Console</h1>
                <span className="field-hint">
                  BullMQ workers stream keyset chunks directly to MinIO (XLSX multi-sheet repeats,
                  ZIP + media, JSON/GeoJSON) with CSV formula-injection protection.
                </span>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <input
                  id="use-labels-toggle"
                  type="checkbox"
                  checked={exportUseLabels}
                  onChange={(e) => setExportUseLabels(e.target.checked)}
                />
                <label htmlFor="use-labels-toggle">Use localized ({locale}) column headers</label>
              </div>
            </div>

            {sampleFlattenedExport && (
              <div className="panel">
                <h2>Normalized Repeat-Group Export Preview</h2>
                <pre className="code-preview">
                  {JSON.stringify(sampleFlattenedExport, null, 2)}
                </pre>
              </div>
            )}
          </section>
        )}
      </main>

      <dialog ref={conflictDialogRef} aria-labelledby="conflict-dialog-title">
        <h1 id="conflict-dialog-title" style={{ marginTop: 0, fontSize: '1.2rem' }}>
          3-Way Field Merge (409 Optimistic Lock Conflict)
        </h1>
        {conflictRow && (
          <>
            <p className="field-hint">
              Raw agent submission (<code>raw_payload</code>) remains untouched in{' '}
              <code>submission_revisions</code>. Select which value becomes the next canonical
              revision:
            </p>
            <fieldset style={{ border: '1px solid var(--border-hairline)', borderRadius: '6px' }}>
              <legend>Field: village_name</legend>
              <div className="merge-grid">
                <label className="merge-option">
                  <input
                    type="radio"
                    name="merge-village"
                    checked={mergePickVillage === 'base'}
                    onChange={() => setMergePickVillage('base')}
                  />{' '}
                  <strong>Raw Field Capture</strong>
                  <div>{String(conflictRow.rawPayload.village_name ?? '')}</div>
                </label>
                <label className="merge-option">
                  <input
                    type="radio"
                    name="merge-village"
                    checked={mergePickVillage === 'yours'}
                    onChange={() => setMergePickVillage('yours')}
                  />{' '}
                  <strong>Your Supervisor Edit</strong>
                  <div>Bonaberi (Supervisor Review)</div>
                </label>
                <label className="merge-option">
                  <input
                    type="radio"
                    name="merge-village"
                    checked={mergePickVillage === 'latest'}
                    onChange={() => setMergePickVillage('latest')}
                  />{' '}
                  <strong>Latest Server (v{conflictRow.revision})</strong>
                  <div>{String(conflictRow.currentPayload.village_name ?? '')}</div>
                </label>
              </div>
            </fieldset>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn"
                onClick={() => conflictDialogRef.current?.close()}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={applyMergeResolution}>
                Commit Revision v{conflictRow.revision + 1}
              </button>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
