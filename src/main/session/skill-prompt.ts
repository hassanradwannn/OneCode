import { invokedSkills } from '../../shared/skill-invocation.js';
import { listSkillLibrary, readLibrarySkill, type SkillLibraryScope } from '../skill-library.js';
import { readSkillAtRevision } from '../skills.js';
import type { RoutedSkillSelection } from '../../shared/skill-routing.js';
import type { SkillLibrary } from '../../shared/skills.js';
import { effectiveCapabilities, getConfig } from '../config.js';

/** Read once at the input owner's preparation boundary. deliveryText owns retries. */
export type SelectedSkill = { id: string; text: string; path?: string };
export async function selectedSkillInstructions(authored: string, scope: SkillLibraryScope = {}, library?: SkillLibrary,
  autoSkills: readonly RoutedSkillSelection[] = [], localDesktop = false): Promise<SelectedSkill[]> {
  const sections: SelectedSkill[] = [];
  const ids = invokedSkills(authored);
  if (!ids.length && autoSkills.length) {
    for (const selection of autoSkills) {
      const skill = await readSkillAtRevision(selection.id, selection.revision);
      sections.push({ id: selection.id, path: skill.summary.path, text: skill.text.replace(/\r\n?/g, '\n') });
    }
    return sections;
  }
  // Resolve an explicitly requested CUA skill before the local model plans the
  // desktop task, using the existing explicit and frozen selections first.
  if (!ids.length && localDesktop && effectiveCapabilities(getConfig()).read &&
      /(?:^\s*|[.!?,]\s+|\band\s+)(?:please\s+|you can\s+|can you\s+)?(?:use|follow)\s+(?:the\s+)?(?:installed\s+)?`?cua(?:[ -]driver)?(?=$|[\s`.,;:!?])/i.test(authored)) {
    library ??= await listSkillLibrary(scope);
    if (library.includeInstructions) {
      const matches = library.skills.filter(skill => skill.name.toLowerCase() === 'cua-driver' || skill.id === 'cua-driver');
      const selected = matches.find(skill => skill.id === 'cua-driver') ?? (matches.length === 1 ? matches[0] : undefined);
      if (selected) ids.push(selected.id);
    }
  }
  if (!ids.length) return sections;
  const current = library ?? await listSkillLibrary(scope);
  for (const id of ids) {
    const skill = await readLibrarySkill(id, scope, current);
    sections.push({ id, path: skill.summary.path, text: skill.text.replace(/\r\n?/g, '\n') });
  }
  return sections;
}
