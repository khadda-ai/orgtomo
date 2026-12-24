// orgtomo people prefer --person "<Name>" --field <preference> --value <value> --basis "<where it was observed>"
import { proposePreference, PREFERENCES } from '../people.js';

/** @param {{root: string, cfg: object, opt: object, actor: string|null, need: Function}} ctx */
export default function peoplePrefer({ root, cfg, opt, actor, need }) {
  return proposePreference(root, cfg, { person: need(opt.person, '--person "<Name>"'), field: need(opt.field, `--field <${PREFERENCES.join('|')}>`), value: need(opt.value, '--value <value>'), basis: need(opt.basis, '--basis "<meeting id or ticket key>"'), actor: actor || 'terminal' });
}
peoplePrefer.summary = 'Propose a reader preference of a person (role, language, detail, glossary). It counts only after a person confirmed it.';
