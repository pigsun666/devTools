import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ObjectStructure } from '../src/renderer/postgres/ObjectDetails';
import {
  cloneDraft,
  composePgType,
  createEmptyColumn,
  createEmptyDraft,
  diffTableDraft,
  parsePgType,
  structureToDraft,
  togglePrimaryKey,
  validateTableDraft,
} from '../src/renderer/postgres/table-design-model';

test('parsePgType and composePgType round-trip standard PostgreSQL types', () => {
  assert.deepEqual(parsePgType('character varying(120)'), { baseType: 'varchar', length: '120', scale: '', isArray: false });
  assert.equal(composePgType({ baseType: 'varchar', length: '120', scale: '', isArray: false }), 'varchar(120)');

  assert.deepEqual(parsePgType('numeric(12, 2)'), { baseType: 'numeric', length: '12', scale: '2', isArray: false });
  assert.equal(composePgType({ baseType: 'numeric', length: '12', scale: '2', isArray: false }), 'numeric(12, 2)');

  assert.deepEqual(parsePgType('timestamp with time zone'), { baseType: 'timestamptz', length: '', scale: '', isArray: false });
  assert.deepEqual(parsePgType('text[]'), { baseType: 'text', length: '', scale: '', isArray: true });
  assert.equal(composePgType({ baseType: 'text', length: '', scale: '', isArray: true }), 'text[]');
});

test('togglePrimaryKey manages composite primary key order and enforces NOT NULL', () => {
  const colA = createEmptyColumn({ name: 'tenant_id', baseType: 'bigint', notNull: false });
  const colB = createEmptyColumn({ name: 'user_id', baseType: 'bigint', notNull: false });
  const colC = createEmptyColumn({ name: 'seq', baseType: 'integer', notNull: false });

  let cols = togglePrimaryKey([colA, colB, colC], colB.uid);
  assert.equal(cols[1].primaryKeyOrder, 1);
  assert.equal(cols[1].notNull, true);

  cols = togglePrimaryKey(cols, colA.uid);
  assert.equal(cols[0].primaryKeyOrder, 2);
  assert.equal(cols[0].notNull, true);

  cols = togglePrimaryKey(cols, colC.uid);
  assert.equal(cols[2].primaryKeyOrder, 3);

  // Removing the first key shifts remaining keys to 1 and 2
  cols = togglePrimaryKey(cols, colB.uid);
  assert.equal(cols[1].primaryKeyOrder, null);
  assert.equal(cols[0].primaryKeyOrder, 1);
  assert.equal(cols[2].primaryKeyOrder, 2);
});

test('validateTableDraft detects table, column, index, foreign key and check errors', () => {
  const draft = createEmptyDraft('public');
  draft.table = '';
  draft.columns = [
    createEmptyColumn({ name: 'id', baseType: 'bigint', notNull: false, primaryKeyOrder: 1 }),
    createEmptyColumn({ name: 'id', baseType: 'varchar', length: '0', scale: '2', identity: 'by_default', defaultExpression: '1;' }),
  ];
  draft.indexes = [
    { uid: 'i1', name: '', columns: ['missing_col'], method: 'btree', unique: false, comment: '' },
  ];
  draft.foreignKeys = [
    {
      uid: 'f1', name: '', columns: ['id'], referenceSchema: 'public', referenceTable: 'users',
      referenceColumns: ['a', 'b'], onDelete: 'CASCADE', onUpdate: 'NO ACTION', comment: '',
    },
  ];
  draft.checks = [
    { uid: 'c1', name: '', expression: '', comment: '' },
  ];

  const errs = validateTableDraft(draft);
  assert(errs.some(e => e.field === 'table'));
  assert(errs.some(e => e.field === 'notNull'));
  assert(errs.some(e => e.message.includes('重复')));
  assert(errs.some(e => e.field === 'length'));
  assert(errs.some(e => e.field === 'identity' || e.field === 'defaultExpression'));
  assert(errs.some(e => e.tab === 'indexes' && e.field === 'columns'));
  assert(errs.some(e => e.tab === 'foreignKeys' && e.field === 'referenceColumns'));
  assert(errs.some(e => e.tab === 'checks' && e.field === 'expression'));
});

test('diffTableDraft generates ordered DDL for create and alter (including composite PK & column rename)', () => {
  const createDraft = createEmptyDraft('app');
  createDraft.table = 'order_items';
  createDraft.tableComment = '订单明细';
  createDraft.columns = [
    createEmptyColumn({ name: 'order_id', baseType: 'bigint', notNull: true, primaryKeyOrder: 1 }),
    createEmptyColumn({ name: 'item_no', baseType: 'integer', notNull: true, primaryKeyOrder: 2 }),
    createEmptyColumn({ name: 'created_at', baseType: 'timestamptz', notNull: true, defaultExpression: 'now()', comment: '创建时间' }),
  ];
  createDraft.indexes = [
    { uid: 'idx1', name: '', columns: ['created_at'], method: 'btree', unique: false, comment: '' },
  ];
  createDraft.foreignKeys = [
    {
      uid: 'fk1', name: '', columns: ['order_id'], referenceSchema: 'app', referenceTable: 'orders',
      referenceColumns: ['id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION', comment: '',
    },
  ];
  createDraft.checks = [
    { uid: 'chk1', name: '', expression: 'item_no > 0', comment: '' },
  ];

  const created = diffTableDraft('create', undefined, createDraft);
  assert.deepEqual(created.operations.map(o => o.kind), ['column', 'column', 'column', 'primary', 'foreign', 'check', 'index', 'tableComment']);
  assert.match(created.previewSql, /CREATE TABLE "app"\."order_items"/);
  assert.match(created.previewSql, /PRIMARY KEY \("order_id", "item_no"\)/);
  assert.match(created.previewSql, /ON DELETE CASCADE/);

  const existing: ObjectStructure = {
    tableComment: 'old comment',
    columns: [
      { name: 'id', type: 'bigint', notNull: true, defaultValue: null, comment: null, primaryKey: true, primaryKeyPosition: 1, identity: 'd' },
      { name: 'title', type: 'character varying(100)', notNull: false, defaultValue: null, comment: null, primaryKey: false, primaryKeyPosition: null },
      { name: 'legacy', type: 'text', notNull: false, defaultValue: null, comment: null, primaryKey: false, primaryKeyPosition: null },
    ],
    indexes: [
      { name: 'items_pkey', oid: '1', definition: 'CREATE UNIQUE INDEX items_pkey ON public.items (id)', method: 'btree', unique: true, primary: true, valid: true, owner: 'u', tablespace: null, comment: null, fields: ['id'] },
      { name: 'idx_legacy', oid: '2', definition: 'CREATE INDEX idx_legacy ON public.items (legacy)', method: 'btree', unique: false, primary: false, valid: true, owner: 'u', tablespace: null, comment: null, fields: ['legacy'] },
    ],
    constraints: [
      { name: 'items_pkey', type: 'p', oid: '10', definition: 'PRIMARY KEY (id)', comment: null, columns: ['id'] },
    ],
    rules: [],
    triggers: [],
  };

  const initial = structureToDraft('public', 'items', existing);
  assert.equal(initial.indexes.length, 1);
  assert.equal(initial.columns[0].primaryKeyOrder, 1);

  const edited = cloneDraft(initial);
  edited.columns[1].name = 'name';
  edited.columns[1].length = '200';
  edited.columns[1].notNull = true;
  edited.columns[2].deleted = true;
  edited.columns = togglePrimaryKey(edited.columns, edited.columns[1].uid); // composite PK: id + name
  edited.indexes[0].deleted = true;
  edited.tableComment = 'new comment';

  const altered = diffTableDraft('alter', initial, edited);
  assert.deepEqual(
    altered.operations.map(o => o.kind),
    ['dropIndex', 'dropConstraint', 'renameColumn', 'alterColumn', 'primary', 'dropColumn', 'tableComment'],
  );
  const pkOp = altered.operations.find(o => o.kind === 'primary');
  assert.deepEqual(pkOp?.columns, ['id', 'name']);
});
