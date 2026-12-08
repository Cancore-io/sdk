import Ajv2020 from 'ajv/dist/2020';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CANTON_LEG_KINDS, CANTON_OPS, CANTON_REGISTRY_STATES, CANTON_TRANSFER_OUTCOMES, DECLINE_REASONS, ERROR_CODES, ERROR_HTTP_STATUS, EXEMPT_REASONS, EXPIRED_RESULTS, PENALTY_STEPS, QUOTE_ACK_STATUSES,
  QUOTE_FINAL_STATUSES, TICKET_LIST_STATUSES, TICKET_REFUSED_REASONS,
} from './messages';
import { MESSAGE_DIRECTIONS, messageSchemaRef, PROTOCOL_SCHEMAS, REST_ENDPOINTS, REST_ONLY_TYPES, SCHEMA_VOCABULARY } from './schemas';

type Frame = Record<string, unknown>;
type Defs = Record<string, Record<string, unknown>>;
const { examples } = JSON.parse(readFileSync(join(__dirname, '..', '..', 'spec', 'protocol', 'vectors', 'messages.json'), 'utf8')) as { examples: Record<string, Frame[]> };
const defs = (s: unknown) => (s as { $defs: Defs }).$defs;

const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addVocabulary([...SCHEMA_VOCABULARY]);
for (const s of Object.values(PROTOCOL_SCHEMAS)) ajv.addSchema(s as object);
const errorsOf = (type: string, frame: unknown, dir?: 'S2F' | 'F2S') => (ajv.validate(messageSchemaRef(type, dir), frame) ? [] : ajv.errors!);
const example = (type: string, i = 0): Frame => structuredClone(examples[type]![i]!);
/** The S→F copy of a frame type: the example carrying the gateway sig. */
const s2fExample = (type: string): Frame => structuredClone(examples[type]!.find((e) => 'sig' in e && !('msgSig' in e))!);
/** The F→S copy of a frame type: the example carrying the filler's msgSig. */
const f2sExample = (type: string): Frame => structuredClone(examples[type]!.find((e) => 'msgSig' in e)!);
const OPEN = { $ref: 'messages.schema.json#/$defs/futureEnumValue' };
const OPEN_LOCAL = { $ref: '#/$defs/futureEnumValue' };
const OPEN_FORM = { type: 'string', pattern: '^[a-z][a-z0-9-]*$' };
/** A Canton op added within v1: dotted lowercase, like the known ones. */
const OPEN_OP = { type: 'string', pattern: '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$' };
/** The known values of an open enum: `anyOf: [{enum: known}, futureEnumValue]`. */
const known = (node: unknown) => {
  const [head, open] = (node as { anyOf: [{ enum: unknown[] }, unknown] }).anyOf;
  expect([OPEN, OPEN_LOCAL, OPEN_FORM, OPEN_OP]).toContainEqual(open);
  return head.enum;
};

test('the three schemas compile in strict mode, every $def of every one', () => {
  for (const [name, schema] of Object.entries(PROTOCOL_SCHEMAS)) {
    const id = (schema as { $id: string }).$id;
    expect(id).toBe(`https://cancore.io/schemas/filler-protocol/v1/${name}.schema.json`);
    for (const def of Object.keys(defs(schema))) expect(() => ajv.getSchema(`${id}#/$defs/${def}`)).not.toThrow();
  }
});

test('28 frame types, each with a direction and at least one valid example', () => {
  expect(Object.keys(MESSAGE_DIRECTIONS)).toHaveLength(28);
  expect(MESSAGE_DIRECTIONS['ticket.offer']).toBe('S2F');
  expect(MESSAGE_DIRECTIONS['ticket.intent']).toBe('F2S');
  expect(MESSAGE_DIRECTIONS.ping).toBe('both');
  expect(MESSAGE_DIRECTIONS.error).toBe('both');
  for (const type of Object.keys(MESSAGE_DIRECTIONS)) {
    expect(examples[type]?.length).toBeGreaterThan(0);
    for (const frame of examples[type]!) expect(errorsOf(type, frame)).toEqual([]);
  }
});

// A3: a wrong value type is refused, and the error names the field.
test.each([
  ['quote', 'amountOut', 999000000],
  ['ticket.intent', 'attempt', '0'],
  ['ticket.intent', 'deliveryKey', '0x742D35CC6634C0532925A3B844BC454E4438F44F'],
  ['ticket.intent', 'repayTo', '0x742d35cc6634c0532925a3b844bc454e4438f44e'],
  ['ticket.offer', 'orderHash', 'ab'.repeat(32)],
  ['quote.request', 'windowCloseAt', '1789999992'],
  ['quote.request', 'windowCloseAt', 1789999992],
])('A3 %s.%s = %j is refused, naming the field', (type, field, bad) => {
  const frame = { ...example(type), [field]: bad };
  const errors = errorsOf(type, frame);
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.map((e) => e.instancePath)).toContain(`/${field}`);
});

test('A4: an unknown field is ignored, and an unknown S→F type passes the envelope a taker checks first', () => {
  expect(errorsOf('ticket.offer', { ...example('ticket.offer'), x: 1 })).toEqual([]);
  const future = { type: 'future.info', id: 'g-99', fillerId: 'acme-markets', sentAt: 1790000000000, sig: example('ticket.offer').sig, note: 'new in v1.1' };
  expect(ajv.validate(messageSchemaRef('s2fEnvelope'), future)).toBe(true);
});

describe('D-C: every S→F frame is addressed, timed and signed, heartbeats included', () => {
  const s2f = Object.entries(MESSAGE_DIRECTIONS).filter(([, d]) => d !== 'F2S').map(([t]) => t);
  test.each(s2f)('%s', (type) => {
    const frame = s2fExample(type);
    expect(errorsOf(type, frame, 'S2F')).toEqual([]);
    for (const field of ['id', 'sentAt', 'sig']) expect(errorsOf(type, { ...frame, [field]: undefined }, 'S2F').length).toBeGreaterThan(0);
    expect(errorsOf(type, { ...frame, sentAt: 1790000000 }, 'S2F').length).toBeGreaterThan(0); // seconds, not ms
    const unaddressed = errorsOf(type, { ...frame, fillerId: undefined }, 'S2F');
    // only a gateway error may go unaddressed: the refusal of a login (POST /v1/filler/auth)
    expect(unaddressed.length > 0).toBe(type !== 'error');
  });
  test('auth.challenge is addressed: a challenge without the fillerId it was asked for is refused', () => {
    expect(example('auth.challenge').fillerId).toBe('acme-markets');
    expect(errorsOf('auth.challenge', { ...example('auth.challenge'), fillerId: undefined }).length).toBeGreaterThan(0);
  });
  test.each(['ping', 'pong', 'error'])('%s: each direction checks its own signature — msgSig from the filler, sig from the gateway', (type) => {
    const f2s = f2sExample(type);
    expect(errorsOf(type, f2s, 'F2S')).toEqual([]);
    expect(errorsOf(type, f2s, 'S2F').length).toBeGreaterThan(0);
    expect(errorsOf(type, s2fExample(type), 'F2S').length).toBeGreaterThan(0);
    expect(errorsOf(type, s2fExample(type))).toEqual([]);
  });
});

// protocol §3.4, S-19: no filler message is accepted unsigned, unaddressed, untimed or without an id — no exceptions.
describe('every F→S frame carries the envelope: id, fillerId, sentAt (ms) and msgSig', () => {
  const f2s = Object.entries(MESSAGE_DIRECTIONS).filter(([, d]) => d !== 'S2F').map(([t]) => t);
  test('ticket.decline, quote.reconfirm.reply, pong and error are among them', () => {
    expect(f2s).toEqual(expect.arrayContaining(['ticket.decline', 'quote.reconfirm.reply', 'pong', 'error', 'fill.reported', 'auth.response']));
  });
  test.each(f2s)('%s', (type) => {
    const frames = examples[type]!.filter((e) => 'msgSig' in e);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(errorsOf(type, frame, 'F2S')).toEqual([]);
      for (const field of ['msgSig', 'fillerId', 'sentAt', 'id']) expect([field, errorsOf(type, { ...frame, [field]: undefined }, 'F2S').length > 0]).toEqual([field, true]);
      expect(errorsOf(type, { ...frame, sentAt: 1790000000 }, 'F2S').length).toBeGreaterThan(0); // seconds, not ms
      expect(errorsOf(type, { ...frame, sentAt: '1790000000000' }, 'F2S').length).toBeGreaterThan(0); // a JSON integer, not a string
      expect(errorsOf(type, { ...frame, fillerId: 'Acme Markets' }, 'F2S').length).toBeGreaterThan(0);
      expect(errorsOf(type, { ...frame, id: '' }, 'F2S').length).toBeGreaterThan(0);
      expect(errorsOf(type, { ...frame, id: 'x'.repeat(65) }, 'F2S').length).toBeGreaterThan(0);
      expect(errorsOf(type, { ...frame, msgSig: `0x${'00'.repeat(64)}00` }, 'F2S').length).toBeGreaterThan(0);
    }
  });
  test('a REST request body carries it too: the stake binding', () => {
    const rest = (value: unknown) => ajv.validate('https://cancore.io/schemas/filler-protocol/v1/rest.schema.json#/$defs/stakeBindingRequest', value);
    const { id, fillerId, sentAt, msgSig } = example('fill.reported');
    const envelope = { id: `${id}-stake`, fillerId, sentAt, msgSig };
    const binding = { partnerId: 'acme-markets', stakingAddress: `0x${'ab'.repeat(20)}`, chainId: '1', nonce: '1', sig: msgSig };
    expect(rest({ ...envelope, ...binding })).toBe(true);
    expect(rest(binding)).toBe(false);
  });
});

describe('variant A fields', () => {
  test('ticket.intent names its deliveryKey and repayTo; the Canton-destination intent names the zero address', () => {
    const intent = example('ticket.intent', 0);
    for (const field of ['deliveryKey', 'repayTo', 'sig']) expect(errorsOf('ticket.intent', { ...intent, [field]: undefined }).length).toBeGreaterThan(0);
    expect(example('ticket.intent', 1).deliveryKey).toBe(`0x${'00'.repeat(20)}`);
    expect(errorsOf('ticket.intent', example('ticket.intent', 1))).toEqual([]);
  });
  test('the issued EVM ticket is the seven-field FillTicket; the Canton form carries repayTo', () => {
    const evm = example('ticket.issued', 0);
    const ticket = evm.ticket as Frame;
    expect(Object.keys(ticket)).toEqual(['orderHash', 'fillerId', 'deliveryKey', 'repayTo', 'attempt', 'validFrom', 'validUntil']);
    for (const field of ['fillerId', 'deliveryKey', 'repayTo']) {
      expect(errorsOf('ticket.issued', { ...evm, ticket: { ...ticket, [field]: undefined } }).length).toBeGreaterThan(0);
    }
    expect(errorsOf('ticket.issued', { ...evm, ticket: { ...ticket, fillerId: 'acme-markets' } }).length).toBeGreaterThan(0); // bytes32 on-chain form
    expect(errorsOf('ticket.issued', { ...example('ticket.issued', 1), repayTo: undefined }).length).toBeGreaterThan(0);
  });
  test('quote: the signed FillerQuote names the fillerId of the envelope, not an address', () => {
    expect(example('quote')).not.toHaveProperty('filler');
    expect(errorsOf('quote', { ...example('quote'), fillerId: undefined }).length).toBeGreaterThan(0);
  });
  test('repayTo of an EVM source: a non-zero top 12 bytes or the zero address is refused', () => {
    const evm = (value: string) => ajv.validate(messageSchemaRef('repayToEvm'), value);
    const padded = `0x${'00'.repeat(12)}742d35cc6634c0532925a3b844bc454e4438f44e`;
    expect(evm(padded)).toBe(true);
    expect(evm(`0x01${'00'.repeat(11)}742d35cc6634c0532925a3b844bc454e4438f44e`)).toBe(false);
    expect(evm(`0x${'00'.repeat(11)}01742d35cc6634c0532925a3b844bc454e4438f44e`)).toBe(false);
    expect(evm(`0x${'ff'.repeat(32)}`)).toBe(false);
    expect(evm(`0x${'00'.repeat(32)}`)).toBe(false);
    expect(evm('0x742d35cc6634c0532925a3b844bc454e4438f44e')).toBe(false); // unpadded
    expect(evm(padded.toUpperCase().replace('0X', '0x'))).toBe(false); // senders emit lowercase
  });
  test('error RATE_LIMITED carries retryAfterMs, an integer of at least 1 ms', () => {
    const limited = examples.error!.find((e) => e.code === 'RATE_LIMITED')!;
    expect(limited).toMatchObject({ retryAfterMs: 850, fillerId: 'acme-markets' });
    expect(errorsOf('error', limited, 'S2F')).toEqual([]);
    expect(errorsOf('error', { ...limited, retryAfterMs: undefined }, 'S2F')).toEqual([]); // optional
    for (const bad of [0, 1.5, '850', -1]) expect([bad, errorsOf('error', { ...limited, retryAfterMs: bad }, 'S2F').length > 0]).toEqual([bad, true]);
  });
  test('error TICKET_REFUSED names the failed pre-ticket check', () => {
    const refused = example('error', 2);
    expect(refused.code).toBe('TICKET_REFUSED');
    expect(errorsOf('error', refused, 'S2F')).toEqual([]);
    expect(errorsOf('error', { ...refused, reason: undefined }, 'S2F').length).toBeGreaterThan(0);
    expect(errorsOf('error', { ...refused, reason: 'NEW_CHECK' }, 'S2F')).toEqual([]); // open enum (V-2)
  });
});

describe('conditional shapes', () => {
  test.each(['quote.reconfirm.reply', 'ticket.decline'])('CAN-3797 %s validates the price claim pair and wire boundaries', (type) => {
    const frame = { ...example(type), accept: false, reason: 'PRICE_MOVED', midE18: '1', shiftBps: 0 };
    expect(errorsOf(type, frame)).toEqual([]);
    const { midE18: _mid, shiftBps: _shift, ...plain } = frame;
    expect(errorsOf(type, plain)).toEqual([]);
    expect(errorsOf(type, { ...plain, midE18: '1' }).length).toBeGreaterThan(0);
    expect(errorsOf(type, { ...plain, shiftBps: 0 }).length).toBeGreaterThan(0);
    for (const shiftBps of [-2147483648, 2147483647]) expect(errorsOf(type, { ...frame, shiftBps })).toEqual([]);
    for (const shiftBps of [-2147483649, 2147483648, 1.5, '1']) expect(errorsOf(type, { ...frame, shiftBps }).length).toBeGreaterThan(0);
    for (const midE18 of [1, '01', '-1', '1'.repeat(79)]) expect(errorsOf(type, { ...frame, midE18 }).length).toBeGreaterThan(0);
  });

  test('ticket.issued: form discriminates; extra fields of the other shape are ignored (V-2)', () => {
    const evm = example('ticket.issued', 0);
    const canton = example('ticket.issued', 1);
    expect(errorsOf('ticket.issued', { ...evm, form: 'canton' }).length).toBeGreaterThan(0);
    expect(errorsOf('ticket.issued', { ...evm, form: undefined }).length).toBeGreaterThan(0);
    expect(errorsOf('ticket.issued', { ...canton, ticket: evm.ticket, ticketSig: evm.ticketSig, form: 'evm' })).toEqual([]);
    expect(errorsOf('ticket.issued', { ...canton, deliveryOrderCid: undefined }).length).toBeGreaterThan(0);
  });
  test('ticket.issued: a form added within v1 is checked against the common fields only (V-2)', () => {
    const { ticket: _t, ticketSig: _s, ...base } = example('ticket.issued', 0);
    expect(errorsOf('ticket.issued', { ...base, form: 'solana', programId: 'x' })).toEqual([]);
    expect(errorsOf('ticket.issued', { ...base, form: 'Sol Ana' }).length).toBeGreaterThan(0);
    expect(errorsOf('ticket.issued', { ...base, form: 'solana', sig: undefined }).length).toBeGreaterThan(0);
    expect(errorsOf('ticket.issued', { ...base, form: 'solana', orderHash: undefined }).length).toBeGreaterThan(0);
  });
  test('ticket.expired EXEMPT needs its reason; an unknown reason is accepted (V-2)', () => {
    expect(errorsOf('ticket.expired', { ...example('ticket.expired', 1), exemptReason: undefined }).length).toBeGreaterThan(0);
    expect(errorsOf('ticket.expired', { ...example('ticket.expired', 1), exemptReason: 'SOLAR_FLARE' })).toEqual([]);
    expect(errorsOf('ticket.expired', { ...example('ticket.expired', 1), exemptReason: 'solar flare' }).length).toBeGreaterThan(0);
  });
  test('quote.reconfirm.reply: an accept carries the FillerQuote sig, a decline only the envelope msgSig', () => {
    expect(errorsOf('quote.reconfirm.reply', { ...example('quote.reconfirm.reply', 0), sig: undefined }).length).toBeGreaterThan(0);
    expect(errorsOf('quote.reconfirm.reply', example('quote.reconfirm.reply', 1))).toEqual([]);
    expect(errorsOf('quote.reconfirm.reply', { ...example('quote.reconfirm.reply', 1), msgSig: undefined }).length).toBeGreaterThan(0);
  });
  test.each([
    ['quote', 'requestId', 'has space'],
    ['auth.response', 'fillerId', 'Acme'],
    ['auth.response', 'nonce', '0x01'],
    ['quote', 'nonce', '01'],
    ['quote', 'amountOut', '1'.repeat(79)],
    ['ticket.intent', 'attempt', 2 ** 32],
    ['quote.request', 'route', { src: 'eip155:01', dst: 'canton:cancore' }],
    ['quote', 'sig', `0x${'00'.repeat(65)}`],
    ['quote', 'sig', `0x${'00'.repeat(64)}01`],
    ['quote', 'sig', `0x${'00'.repeat(32)}80${'00'.repeat(31)}1b`], // s with its top bit set: high-s
    ['ticket.decline', 'reason', 'no_inventory'],
    ['error', 'code', '9_BAD'],
  ])('%s.%s = %j is refused', (type, field, bad) => {
    expect(errorsOf(type, { ...example(type), [field]: bad }).length).toBeGreaterThan(0);
  });
  test('sig65: v is 27 or 28', () => {
    for (const v of ['1b', '1c']) expect(errorsOf('quote', { ...example('quote'), sig: `0x${'00'.repeat(64)}${v}` })).toEqual([]);
  });
  test('order.feeBps is a uint16', () => {
    const offer = example('ticket.offer');
    const withFee = (feeBps: string) => errorsOf('ticket.offer', { ...offer, order: { ...(offer.order as object), feeBps } });
    for (const ok of ['0', '9', '30', '9999', '10000', '59999', '65099', '65529', '65535']) expect([ok, withFee(ok)]).toEqual([ok, []]);
    for (const bad of ['65536', '65540', '65600', '66000', '70000', '99999', '100000', '030']) expect([bad, withFee(bad).length > 0]).toEqual([bad, true]);
  });
});

// V-2: a value added to an enum within v1 is accepted, and the receiver treats it as OTHER/generic.
test.each([
  ['ticket.decline', 'reason', 'NEW_REASON'],
  ['error', 'code', 'SLOW_DOWN_2'],
  ['ticket.expired', 'result', 'CANCELLED'],
  ['quote.ack', 'status', 'THROTTLED'],
  ['penalty.applied', 'step', 'L5'],
])('V-2 %s.%s = %j (unknown) is accepted', (type, field, value) => {
  expect(errorsOf(type, { ...example(type), [field]: value })).toEqual([]);
});

test('the enums of the schemas are the exported constants', () => {
  const m = defs(PROTOCOL_SCHEMAS.messages);
  const r = defs(PROTOCOL_SCHEMAS.rest);
  expect(known(m.declineReason)).toEqual([...DECLINE_REASONS]);
  expect(known(m.errorCode)).toEqual([...ERROR_CODES]);
  expect(known(m.ticketRefusedReason)).toEqual([...TICKET_REFUSED_REASONS]);
  expect(known(m.expiredResult)).toEqual([...EXPIRED_RESULTS]);
  expect(known(m.exemptReason)).toEqual([...EXEMPT_REASONS]);
  expect(known(m.quoteAckStatus)).toEqual([...QUOTE_ACK_STATUSES]);
  expect(known(m.penaltyStep)).toEqual([...PENALTY_STEPS]);
  expect(known((r.quoteRecord!.properties as Defs).status)).toEqual([...QUOTE_FINAL_STATUSES]);
  expect(known((m['ticket.issued']!.properties as Defs).form)).toEqual(['evm', 'canton']);
  expect((r.ticketListQuery!.properties as Defs).status!.enum).toEqual([...TICKET_LIST_STATUSES]);
  expect((PROTOCOL_SCHEMAS.rest as Record<string, unknown>)['x-error-status']).toEqual(ERROR_HTTP_STATUS);
  expect(known(m.cantonOp)).toEqual([...CANTON_OPS]);
  const transferResult = ((m['canton.submitted']!.allOf as Defs[]).find((b) => JSON.stringify(b).includes('"holdings.transfer"'))!.then as Defs);
  expect(known(((transferResult.properties as Defs).result!.properties as Defs).outcome)).toEqual([...CANTON_TRANSFER_OUTCOMES]);
  expect([(m.cantonLegTransaction!.properties as Defs).kind, (m.cantonLegTopology!.properties as Defs).kind]).toEqual(CANTON_LEG_KINDS.map((k) => ({ const: k })));
  expect(known(((r.cantonParty!.properties as Defs).registry!.properties as Defs).state)).toEqual([...CANTON_REGISTRY_STATES]);
  expect(known(((((r.cantonAllocation!.properties as Defs).legs!.items as Defs).properties as Defs).side))).toEqual(['SENDER', 'RECEIVER']);
  expect(known((r.cantonRecipientReadiness!.properties as Defs).reason)).toEqual(['RECIPIENT_NOT_READY', 'INSTRUMENT_NOT_SUPPORTED', null]);
});

// A closed enum is allowed only where the gateway owns the value (a request filter); every other enum is open (V-2).
const CLOSED_ENUMS = ['rest/$defs/ticketListQuery/properties/status'];
test('V-2: no object is closed, and no enum outside the allow-list is closed', () => {
  const closedEnums: string[] = [];
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    expect([path, n.additionalProperties]).not.toEqual([path, false]);
    expect([path, n.unevaluatedProperties]).not.toEqual([path, false]);
    expect([path, n.maxProperties]).not.toEqual([path, 0]);
    expect([path, 'propertyNames' in n]).toEqual([path, false]);
    if ('enum' in n && !path.endsWith('/anyOf/0')) closedEnums.push(path);
    if ('enum' in n && path.endsWith('/anyOf/0')) expect(known(ancestorAt(path))).toEqual(n.enum);
    for (const [k, v] of Object.entries(n)) walk(v, `${path}/${k}`);
  };
  const ancestorAt = (path: string) => path.split('/').slice(0, -2).reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], PROTOCOL_SCHEMAS);
  for (const [name, schema] of Object.entries(PROTOCOL_SCHEMAS)) walk(schema, name);
  expect(closedEnums.sort()).toEqual([...CLOSED_ENUMS].sort());
});

describe('REST', () => {
  const rest = (def: string, value: unknown) => ajv.validate(`https://cancore.io/schemas/filler-protocol/v1/rest.schema.json#/$defs/${def}`, value);
  test('every endpoint names schemas that resolve', () => {
    expect(REST_ENDPOINTS).toHaveLength(21);
    const base = 'https://cancore.io/schemas/filler-protocol/v1/';
    for (const e of REST_ENDPOINTS) {
      for (const ref of [e.request, e.query, e.response, e.errorBody].filter((x): x is string => !!x)) {
        const abs = ref.startsWith('#') ? `${base}rest.schema.json${ref}` : `${base}${ref}`;
        expect(ajv.getSchema(abs)).toBeDefined();
      }
    }
    expect(REST_ENDPOINTS.find((e) => e.path === '/v1/gateway')?.auth).toBe('none');
    expect(REST_ENDPOINTS.filter((e) => e.path.startsWith('/v1/filler/tickets')).every((e) => e.auth === 'bearer')).toBe(true);
    expect(REST_ENDPOINTS.filter((e) => e.path.startsWith('/v1/filler/canton/')).every((e) => e.auth === 'bearer' && !e.errorBody)).toBe(true);
  });
  test('the login is REST only: the challenge is asked for by fillerId; refusals before a signature check are unsigned', () => {
    expect([...REST_ONLY_TYPES].sort()).toEqual(['auth.challenge', 'auth.response', 'routes.set', 'routes.state']);
    const challenge = REST_ENDPOINTS.find((e) => e.path === '/v1/filler/auth/challenge')!;
    expect(challenge).toEqual({
      method: 'GET', path: '/v1/filler/auth/challenge', auth: 'none', query: '#/$defs/challengeQuery',
      response: 'messages.schema.json#/$defs/auth.challenge', errorBody: '#/$defs/unsignedErrorBody',
    });
    expect(rest('challengeQuery', { fillerId: 'acme-markets' })).toBe(true);
    expect(rest('challengeQuery', {})).toBe(false);
    expect(rest('challengeQuery', { fillerId: 'Acme Markets' })).toBe(false);
    expect(rest('unsignedErrorBody', { type: 'error', code: 'RATE_LIMITED', message: 'login rate class over its limit', retryAfterMs: 1200 })).toBe(true);
    expect(rest('unsignedErrorBody', { type: 'error', code: 'UNKNOWN_REQUEST', message: 'unknown fillerId' })).toBe(true);
    expect(rest('unsignedErrorBody', { type: 'error', code: 'RATE_LIMITED', message: 'x', retryAfterMs: 0 })).toBe(false);
    expect(rest('unsignedErrorBody', { type: 'error', code: 'UNAUTHENTICATED', message: 'no live challenge for this fillerId' })).toBe(true);
    expect(REST_ENDPOINTS.filter((e) => e.errorBody).map((e) => e.path)).toEqual(['/v1/filler/auth/challenge', '/v1/filler/auth']);
    expect(REST_ENDPOINTS.find((e) => e.path === '/v1/filler/auth')!.errorBody).toBe('#/$defs/unsignedErrorBody');
  });
  test('CAN-2793 routes.set and routes.state: the filler\'s own routes over REST only, CAIP-2 pairs, unique, at most 50', () => {
    expect(REST_ENDPOINTS.filter((e) => e.path === '/v1/filler/routes')).toEqual([
      { method: 'GET', path: '/v1/filler/routes', auth: 'bearer', response: 'messages.schema.json#/$defs/routes.state' },
      { method: 'POST', path: '/v1/filler/routes', auth: 'bearer', request: 'messages.schema.json#/$defs/routes.set', response: 'messages.schema.json#/$defs/routes.state' },
    ]);
    const set = example('routes.set');
    expect(errorsOf('routes.set', set)).toEqual([]);
    expect(errorsOf('routes.set', { ...set, routes: [] })).toEqual([]);
    expect(errorsOf('routes.set', { ...set, routes: [{ src: 'eip155:56', dst: 'eip155:1' }, { src: 'eip155:56', dst: 'eip155:1' }] })).not.toEqual([]);
    expect(errorsOf('routes.set', { ...set, routes: [{ src: 'eip155:56', dst: 'solana:mainnet' }] })).not.toEqual([]);
    expect(errorsOf('routes.set', { ...set, routes: Array.from({ length: 51 }, (_, i) => ({ src: `eip155:${i + 1}`, dst: 'canton:devnet' })) })).not.toEqual([]);
    expect(errorsOf('routes.set', { ...set, msgSig: undefined })).not.toEqual([]);
    const state = example('routes.state');
    expect(errorsOf('routes.state', state)).toEqual([]);
    expect(errorsOf('routes.state', { ...state, routes: [{ src: 'eip155:56', dst: 'eip155:1' }] })).not.toEqual([]);
    expect(ERROR_HTTP_STATUS.ROUTE_NOT_APPROVED).toBe(403);
  });
  test('bodies: ticket list, token, error, empty', () => {
    expect(rest('ticketList', { items: [example('ticket.offer'), example('ticket.issued')], nextCursor: null })).toBe(true);
    expect(rest('ticketList', { items: [example('quote.ack')], nextCursor: null })).toBe(false);
    expect(rest('authToken', { token: 't', expiresAt: 1790000900000 })).toBe(true);
    expect(rest('authToken', { token: 't', expiresAt: 1790000900 })).toBe(false);
    expect(rest('errorBody', example('error'))).toBe(true);
    expect(rest('empty', {})).toBe(true);
    expect(rest('empty', { receivedAt: 1790000000000 })).toBe(true); // a field added within v1 (V-2)
    expect(rest('ticketListQuery', { status: 'OFFERED', limit: '50' })).toBe(true);
    expect(rest('ticketListQuery', { status: 'EXPIRED' })).toBe(false); // a request filter: the gateway owns the list
    expect(rest('quoteRecord', { quote: example('quote'), ack: example('quote.ack'), status: 'EXPIRED_LATER' })).toBe(true);
  });
});

describe('Canton operations of the filler party (§3.19)', () => {
  const rest = (def: string, value: unknown) => ajv.validate(`https://cancore.io/schemas/filler-protocol/v1/rest.schema.json#/$defs/${def}`, value);
  const ORDER_HASH = `0x${'ab'.repeat(32)}`;

  test('canton.prepare: params are required by op; an op added within v1 passes with any params (V-2)', () => {
    expect(errorsOf('canton.prepare', example('canton.prepare', 2))).toEqual([]);
    expect(errorsOf('canton.prepare', { ...example('canton.prepare', 2), params: { orderHash: ORDER_HASH } })).not.toEqual([]);
    expect(errorsOf('canton.prepare', { ...example('canton.prepare', 0), params: { publicKey: `0x${'11'.repeat(33)}` } })).not.toEqual([]);
    expect(errorsOf('canton.prepare', { ...example('canton.prepare', 0), op: 'party.rotate-key', params: {} })).toEqual([]);
    expect(errorsOf('canton.prepare', { ...example('canton.prepare', 0), op: 'PARTY_ALLOCATE' })).not.toEqual([]);
    const { msgSig: _, ...unsigned } = example('canton.prepare', 1);
    expect(errorsOf('canton.prepare', unsigned)).not.toEqual([]);
  });

  test('canton.prepared: every leg carries what it is over, the summary is checked by op', () => {
    const prepared = example('canton.prepared', 1);
    const leg = (prepared.legs as Frame[])[0]!;
    expect(errorsOf('canton.prepared', prepared)).toEqual([]);
    expect(errorsOf('canton.prepared', { ...prepared, legs: [] })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...prepared, legs: [{ ...leg, hash: '0xab' }] })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...prepared, summary: { orderHash: ORDER_HASH } })).not.toEqual([]);
  });

  test('a transaction leg cannot be signed blind: the prepared transaction and its hashing scheme are required', () => {
    const prepared = example('canton.prepared', 1);
    const { preparedTransaction: _p, ...noTx } = (prepared.legs as Frame[])[0]!;
    const { hashingSchemeVersion: _h, ...noScheme } = (prepared.legs as Frame[])[0]!;
    expect(errorsOf('canton.prepared', { ...prepared, legs: [noTx] })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...prepared, legs: [noScheme] })).not.toEqual([]);
  });

  test('a topology leg comes with party.allocate only, with the transactions its multihash is over', () => {
    const allocate = example('canton.prepared', 0);
    const topology = (allocate.legs as Frame[])[0]!;
    expect(errorsOf('canton.prepared', allocate)).toEqual([]);
    const { topologyTransactions: _t, ...bare } = topology;
    expect(errorsOf('canton.prepared', { ...allocate, legs: [bare] })).not.toEqual([]);
    // slipped into another op beside its transaction, or alone, it does not pass
    const fill = example('canton.prepared', 1);
    expect(errorsOf('canton.prepared', { ...fill, legs: [...(fill.legs as Frame[]), topology] })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...fill, legs: [topology] })).not.toEqual([]);
    // and an op added within v1 prepares transactions only
    expect(errorsOf('canton.prepared', { ...fill, op: 'party.rotate-key', summary: {}, legs: [topology] })).not.toEqual([]);
  });

  test('the kind of a leg is closed: an unknown kind is refused, not signed', () => {
    const fill = example('canton.prepared', 1);
    const leg = (fill.legs as Frame[])[0]!;
    expect(errorsOf('canton.prepared', { ...fill, legs: [{ ...leg, kind: 'transaction-v2' }] })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...example('canton.prepared', 0), legs: [{ ...leg, kind: 'multisig' }] })).not.toEqual([]);
  });

  test('canton.submit: Ed25519 signatures, one per leg; canton.submitted names what was created', () => {
    const submit = example('canton.submit');
    expect(errorsOf('canton.submit', submit)).toEqual([]);
    expect(errorsOf('canton.submit', { ...submit, signatures: [{ legId: 'delivery-fill-0', signature: `0x${'00'.repeat(64)}1b` }] })).not.toEqual([]);
    expect(errorsOf('canton.submit', { ...submit, signatures: [] })).not.toEqual([]);
    expect(errorsOf('canton.submitted', example('canton.submitted'))).toEqual([]);
    expect(errorsOf('canton.submitted', { ...example('canton.submitted'), result: {} })).not.toEqual([]);
    expect(errorsOf('canton.submitted', example('canton.submitted', 1))).toEqual([]);
  });

  test('holdings.transfer: asset, amount and receiver required; the summary names the holdings spent', () => {
    const t = example('canton.prepare', 4);
    expect(errorsOf('canton.prepare', t)).toEqual([]);
    expect(errorsOf('canton.prepare', { ...t, params: { asset: (t.params as Frame).asset, amount: '1' } })).not.toEqual([]);
    expect(errorsOf('canton.prepare', { ...t, params: { ...(t.params as Frame), amount: '-1' } })).not.toEqual([]);
    expect(errorsOf('canton.submitted', example('canton.submitted', 2))).toEqual([]);
    expect(errorsOf('canton.submitted', { ...example('canton.submitted', 2), result: {} })).not.toEqual([]);
  });

  test('party.allocate states the hosting the node checks: the Cancore participant, Confirmation, threshold 1', () => {
    const allocate = example('canton.prepared', 0);
    const summary = allocate.summary as Frame;
    expect(errorsOf('canton.prepared', { ...allocate, summary: { ...summary, hosting: { ...(summary.hosting as Frame), permission: 'SUBMISSION' } } })).not.toEqual([]);
    expect(errorsOf('canton.prepared', { ...allocate, summary: { ...summary, hosting: { ...(summary.hosting as Frame), threshold: 2 } } })).not.toEqual([]);
    const { hosting: _h, ...noHosting } = summary;
    expect(errorsOf('canton.prepared', { ...allocate, summary: noHosting })).not.toEqual([]);
  });

  test('the Canton refusals have their HTTP status', () => {
    expect(ERROR_HTTP_STATUS.CANTON_NOT_READY).toBe(409);
    expect(ERROR_HTTP_STATUS.CANTON_REFUSED).toBe(422);
    expect(ERROR_HTTP_STATUS.CANTON_UNAVAILABLE).toBe(503);
    expect(ERROR_HTTP_STATUS.OPERATION_EXPIRED).toBe(410);
    expect(ERROR_HTTP_STATUS.REGISTRY_FACTORY_UNTRUSTED).toBe(422);
    expect(ERROR_HTTP_STATUS.INTENT_SETTLED).toBe(410);
    expect(ERROR_HTTP_STATUS.INTENT_REFUNDED).toBe(410);
  });

  test('reads: the party, its holdings and delivery orders', () => {
    expect(rest('cantonParty', { party: null, publicKey: null, registry: { state: 'NONE', proposalCid: null, entryCid: null } })).toBe(true);
    expect(rest('cantonParty', { party: 'acme::1220ab', publicKey: `0x${'11'.repeat(32)}`, registry: { state: 'ACTIVE', proposalCid: null, entryCid: '00ef' } })).toBe(true);
    expect(rest('cantonParty', { party: 'acme::1220ab', publicKey: null, registry: { state: 'active', proposalCid: null, entryCid: null } })).toBe(false);
    const cnrx = { admin: 'cancore-registry::1220aa', id: 'CNRX' };
    expect(rest('cantonHoldingList', { items: [{ contractId: '00aa', asset: cnrx, amount: '1000.5', locked: false }], nextCursor: null })).toBe(true);
    expect(rest('cantonHoldingList', { items: [{ contractId: '00aa', asset: cnrx, amount: '-1', locked: false }], nextCursor: null })).toBe(false);
    const order = {
      deliveryOrderCid: '00bb', orderHash: ORDER_HASH, attempt: 0, asset: cnrx, amount: '999.0', recipient: 'alice::1220ff',
      repayTo: `0x${'cd'.repeat(32)}`, validUntil: '1790000400',
    };
    expect(rest('cantonDeliveryOrderList', { items: [order], nextCursor: 'c-2' })).toBe(true);
    for (const validFrom of [null, '1790000000']) {
      expect(rest('cantonDeliveryOrderList', { items: [{ ...order, validFrom }], nextCursor: null })).toBe(true);
    }
    for (const validFrom of [1790000000, '-1', '1.5']) {
      expect(rest('cantonDeliveryOrderList', { items: [{ ...order, validFrom }], nextCursor: null })).toBe(false);
    }
    expect(rest('cantonDeliveryOrderList', { items: [{ ...order, validUntil: 1790000400 }], nextCursor: null })).toBe(false);
  });

  describe('preapproval.create (CAN-2904): every field the node checks before it signs is required and typed', () => {
    const ofOp = (type: string) => examples[type]!.findIndex((e) => e.op === 'preapproval.create');
    const without = (frame: Frame, part: string, field: string): Frame => {
      const { [field]: _, ...rest } = frame[part] as Frame;
      return { ...frame, [part]: rest };
    };
    const withField = (frame: Frame, part: string, field: string, value: unknown): Frame => ({ ...frame, [part]: { ...(frame[part] as Frame), [field]: value } });

    test('the vectors carry a prepare, a prepared and a submitted of the op', () => {
      for (const type of ['canton.prepare', 'canton.prepared', 'canton.submitted']) {
        expect(ofOp(type)).toBeGreaterThanOrEqual(0);
        expect(errorsOf(type, example(type, ofOp(type)))).toEqual([]);
      }
    });

    test.each([
      ['canton.prepare', 'params', 'admin'],
      ['canton.prepared', 'summary', 'party'],
      ['canton.prepared', 'summary', 'admin'],
      ['canton.prepared', 'summary', 'instrumentAllowances'],
      ['canton.prepared', 'summary', 'requestedAt'],
      ['canton.prepared', 'summary', 'executeBefore'],
      ['canton.submitted', 'result', 'preapprovalCid'],
    ])('%s without %s.%s is refused', (type, part, field) => {
      expect(errorsOf(type, without(example(type, ofOp(type)), part, field))).not.toEqual([]);
    });

    test.each([
      ['canton.prepare', 'params', 'admin', ''],
      ['canton.prepare', 'params', 'admin', 'a'.repeat(256)],
      ['canton.prepared', 'summary', 'party', ''],
      ['canton.prepared', 'summary', 'admin', ''],
      ['canton.prepared', 'summary', 'instrumentAllowances', ['']],
      ['canton.prepared', 'summary', 'instrumentAllowances', 'CNRX'],
      ['canton.prepared', 'summary', 'instrumentAllowances', Array.from({ length: 11 }, (_, i) => `I${i}`)],
      ['canton.prepared', 'summary', 'requestedAt', 1789990200],
      ['canton.prepared', 'summary', 'executeBefore', '2027-10-20T00:00:00Z'],
      ['canton.prepared', 'summary', 'executeBefore', 1821526200],
      ['canton.submitted', 'result', 'preapprovalCid', ''],
    ])('%s with %s.%s = %j is refused', (type, part, field, bad) => {
      expect(errorsOf(type, withField(example(type, ofOp(type)), part, field, bad))).not.toEqual([]);
    });

    test('an allow-list of ten, or an empty one (every instrument of the admin), passes', () => {
      const prepared = example('canton.prepared', ofOp('canton.prepared'));
      expect(errorsOf('canton.prepared', withField(prepared, 'summary', 'instrumentAllowances', Array.from({ length: 10 }, (_, i) => `I${i}`)))).toEqual([]);
      expect(errorsOf('canton.prepared', withField(prepared, 'summary', 'instrumentAllowances', []))).toEqual([]);
    });

    test('CAN-2931: a DA Utilities preapproval states its operator and no window (null); the window stays required as a key', () => {
      const prepared = example('canton.prepared', ofOp('canton.prepared'));
      const utility = { ...prepared, summary: { ...(prepared.summary as Frame), requestedAt: null, executeBefore: null, operator: 'auth0_007c65f857f1::1220d2' } };
      expect(errorsOf('canton.prepared', utility)).toEqual([]);
      expect(errorsOf('canton.prepared', without(utility, 'summary', 'requestedAt'))).not.toEqual([]);
      expect(errorsOf('canton.prepared', without(utility, 'summary', 'executeBefore'))).not.toEqual([]);
      expect(errorsOf('canton.prepared', withField(utility, 'summary', 'operator', ''))).not.toEqual([]);
      expect(errorsOf('canton.prepared', withField(utility, 'summary', 'operator', null))).not.toEqual([]);
      const party = { party: 'acme::1220ab', publicKey: null, registry: { state: 'ACTIVE', proposalCid: null, entryCid: '00ef' } };
      expect(rest('cantonParty', { ...party, preapprovals: [{ admin: 'cbtc-network::1220aa', contractId: '00pa', instrumentAllowances: ['CBTC'], executeBefore: null }] })).toBe(true);
    });

    test('CAN-2931: a Splice (CC) preapproval states its provider, no window and no allowances', () => {
      const prepared = example('canton.prepared', ofOp('canton.prepared'));
      const splice = { ...prepared, summary: { ...(prepared.summary as Frame), instrumentAllowances: [], requestedAt: null, executeBefore: null, provider: 'cancore::1220ee' } };
      expect(errorsOf('canton.prepared', splice)).toEqual([]);
      expect(errorsOf('canton.prepared', withField(splice, 'summary', 'provider', ''))).not.toEqual([]);
      expect(errorsOf('canton.prepared', withField(splice, 'summary', 'provider', null))).not.toEqual([]);
    });

    test('reads: the party lists its live preapprovals, each one checked', () => {
      const party = { party: 'acme::1220ab', publicKey: null, registry: { state: 'ACTIVE', proposalCid: null, entryCid: '00ef' } };
      const pa = { admin: 'cancore-registry::1220aa', contractId: '00pa', instrumentAllowances: ['CNRX'], executeBefore: '1821526200' };
      expect(rest('cantonParty', { ...party, preapprovals: [pa] })).toBe(true);
      expect(rest('cantonParty', { ...party, preapprovals: [] })).toBe(true);
      for (const field of ['admin', 'contractId', 'instrumentAllowances', 'executeBefore']) {
        const { [field as keyof typeof pa]: _, ...rest_ } = pa;
        expect(rest('cantonParty', { ...party, preapprovals: [rest_] })).toBe(false);
      }
      expect(rest('cantonParty', { ...party, preapprovals: [{ ...pa, executeBefore: 1821526200 }] })).toBe(false);
      expect(rest('cantonParty', { ...party, preapprovals: [{ ...pa, contractId: '' }] })).toBe(false);
      expect(rest('cantonParty', { ...party, preapprovals: [{ ...pa, instrumentAllowances: Array.from({ length: 11 }, (_, i) => `I${i}`) }] })).toBe(false);
      expect(rest('cantonParty', { ...party, preapprovals: pa })).toBe(false);
    });
  });

  test('reads: the Canton-source intent naming the party, with its committed allocation (CAN-1863)', () => {
    const cnrx = { admin: 'cancore-registry::1220aa', id: 'CNRX' };
    const allocation = {
      contractId: '00cc', templateId: `${'ab'.repeat(32)}:Cnrx.Allocation:CnrxAllocationV2`, admin: cnrx.admin, authorizer: 'alice::1220ff',
      committed: true, settlementId: `cancore-intent/${ORDER_HASH.slice(2)}`, executors: ['cancore::1220ee', 'alice::1220ff'], settlementDeadline: '1790003600',
      legs: [
        { legId: 'payout', side: 'SENDER', otherside: 'acme::1220ab', amount: '99.7008973081', instrumentId: 'CNRX' },
        { legId: 'fee', side: 'SENDER', otherside: 'cancore::1220ee', amount: '0.2991026919', instrumentId: 'CNRX' },
      ],
    };
    const intent = {
      intentCid: '00dd', templateId: `${'cd'.repeat(32)}:Intent.SwapIntent:SwapIntent`, orderHash: ORDER_HASH,
      owner: 'alice::1220ff', operator: 'cancore::1220ee', filler: 'acme::1220ab', fillerId: 'acme', requestId: 'req-1',
      asset: cnrx, amount: '100.0', destination: { chainId: '11155111', token: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}` },
      minReceived: { units: '99000000', decimals: 6 }, feeRate: '0.003', fillDeadline: '1790000400', refundAfter: '1790003600', orderCreatedAt: '1789999800',
      allocationCid: '00cc', allocation,
    };
    expect(rest('cantonIntent', intent)).toBe(true);
    const withGuardian = (lockedHoldingGuardian: unknown) => ({ ...intent, allocation: { ...allocation, lockedHoldingGuardian } });
    expect(rest('cantonIntent', withGuardian('guardian::1220aa'))).toBe(true);
    for (const invalid of ['', null, 1]) expect(rest('cantonIntent', withGuardian(invalid))).toBe(false);
    expect(rest('cantonIntent', { ...intent, allocation: null })).toBe(true);
    const { allocation: _a, ...noAllocation } = intent;
    expect(rest('cantonIntent', noAllocation)).toBe(false);
    expect(rest('cantonIntent', { ...intent, fillDeadline: 1790000400 })).toBe(false);
    expect(rest('cantonIntent', { ...intent, destination: { ...intent.destination, token: `0x${'AB'.repeat(20)}` } })).toBe(false);
    expect(rest('cantonIntent', { ...intent, allocation: { ...allocation, legs: [{ ...allocation.legs[0], side: 'sender' }] } })).toBe(false);
    expect(rest('cantonIntent', { ...intent, allocation: { ...allocation, settlementDeadline: null } })).toBe(true);
    // CAN-3408: the settlement factory of the intent; optional, the node refuses without it (V-C7).
    expect(rest('cantonIntent', { ...intent, settlementFactory: { contractId: '00sf', live: false } })).toBe(true);
    expect(rest('cantonIntent', { ...intent, settlementFactory: null })).toBe(true);
    expect(rest('cantonIntent', { ...intent, settlementFactory: { contractId: '00sf' } })).toBe(false);
    expect(rest('cantonIntent', { ...intent, settlementFactory: { contractId: '', live: true } })).toBe(false);
  });

  test('reads: the readiness of the recipient of the party’s DeliveryOrder (CAN-1867, V-R1)', () => {
    const readiness = { orderHash: ORDER_HASH, deliveryOrderCid: '00de', recipient: 'bob::1220cc', asset: { admin: 'cancore-registry::1220aa', id: 'CNRX' }, ready: true, reason: null };
    expect(rest('cantonRecipientReadiness', readiness)).toBe(true);
    expect(rest('cantonRecipientReadiness', { ...readiness, ready: false, reason: 'RECIPIENT_NOT_READY' })).toBe(true);
    expect(rest('cantonRecipientReadiness', { ...readiness, ready: false, reason: 'INSTRUMENT_NOT_SUPPORTED' })).toBe(true);
    expect(rest('cantonRecipientReadiness', { ...readiness, ready: false, reason: 'NOT_YET_KNOWN' })).toBe(true);
    const { reason: _r, ...noReason } = readiness;
    expect(rest('cantonRecipientReadiness', noReason)).toBe(false);
    expect(rest('cantonRecipientReadiness', { ...readiness, ready: 'yes' })).toBe(false);
    expect(rest('cantonRecipientReadiness', { ...readiness, deliveryOrderCid: '' })).toBe(false);
  });
});

test('BUG-1632 restricts directional lookups to frames in that direction', () => {
  expect(() => messageSchemaRef('ticket.receipt', 'S2F')).toThrow(RangeError);
  expect(() => messageSchemaRef('order', 'F2S')).toThrow(RangeError);
  expect(messageSchemaRef('order')).toMatch(/\/order$/);
  expect(messageSchemaRef('ticket.receipt', 'F2S')).toMatch(/\/ticket\.receipt$/);
});
