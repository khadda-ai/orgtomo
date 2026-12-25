// orgtomo learn clusters
import { clusters } from '../learning.js';

/** @param {{root: string}} ctx */
export default function learnClusters({ root }) {
  return clusters(root);
}
learnClusters.summary = 'Mistakes grouped by rule, intent and root cause: the same thing counted once, with who recorded it.';
