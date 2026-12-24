// Evidence ledger. Only the engine writes here. A claim made by an agent is
// accepted only when it points to an entry in this ledger.
//
// Since 0.4 the ledger is kept by receipts.js (numbers reserved in a
// transaction, payloads checked by digest). This file keeps the names the rest
// of the engine has always used.
import { KINDS, listReceipts, getReceipt, readPayload, addReceipt, verifyReceipt } from './receipts.js';

export { KINDS, verifyReceipt };

/** @returns {object[]} all usable evidence entries of a ticket, oldest first */
export const listEvidence = (root, key) => listReceipts(root, key);
export const getEvidence = (root, key, id) => { const r = getReceipt(root, key, id); return r && ['committed', 'legacy'].includes(r.status) ? r : undefined; };
export const readEvidencePayload = (root, key, id) => readPayload(root, key, id);

/**
 * Record one piece of evidence.
 * @param {string} root
 * @param {string} key ticket key
 * @param {{kind: string, org?: string, command?: string, summary: string, ok?: boolean, actor?: string, meta?: object, payload?: unknown, scope?: object}} entry
 * @returns {object} the stored index entry (with id)
 */
export const addEvidence = (root, key, entry) => addReceipt(root, key, entry);
