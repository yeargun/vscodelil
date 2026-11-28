import { conn } from "./cdp.mjs";
import { writeFileSync } from "fs";
const c = await conn(process.argv[2]);
const out = await c.ev(`(() => {
  const se = globalThis.__se;
  const m = se.settingsTreeModel.value || se.settingsTreeModel;
  const root = m.root;
  const settings = {};
  const walk = (g) => ({ id: g.id, label: g.label, level: g.level, isCommon: !!g.isCommonlyUsedGroup,
    children: g.children.map(ch => ch.setting ? (settings[ch.setting.key] = settings[ch.setting.key] || {
      key: ch.setting.key, type: ch.setting.type, enum: ch.setting.enum, enumDescriptions: ch.setting.enumDescriptions,
      enumDescriptionsAreMarkdown: ch.setting.enumDescriptionsAreMarkdown, enumItemLabels: ch.setting.enumItemLabels,
      value: ch.setting.value, description: ch.setting.description, descriptionIsMarkdown: ch.setting.descriptionIsMarkdown,
      markdownDescription: undefined, scope: ch.setting.scope, tags: ch.setting.tags, deprecationMessage: ch.setting.deprecationMessage,
      deprecationMessageIsMarkdown: ch.setting.deprecationMessageIsMarkdown, editPresentation: ch.setting.editPresentation,
      order: ch.setting.order, minimum: ch.setting.minimum, maximum: ch.setting.maximum, maxLength: ch.setting.maxLength, minLength: ch.setting.minLength,
      pattern: ch.setting.pattern, patternErrorMessage: ch.setting.patternErrorMessage, arrayItemType: ch.setting.arrayItemType,
      objectProperties: ch.setting.objectProperties ? Object.keys(ch.setting.objectProperties) : undefined,
      extensionId: ch.setting.extensionInfo && ch.setting.extensionInfo.id, internal: undefined,
      valueType: ch.valueType, displayCategory: ch.displayCategory, displayLabel: ch.displayLabel, title: ch.setting.title,
      categoryLabel: ch.setting.categoryLabel, policy: ch.setting.policyName, restricted: ch.setting.restricted,
    }, { s: ch.setting.key, id: ch.id }) : walk(ch)) });
  const tree = walk(root);
  const toc = (g) => ({ id: g.id, label: g.label, count: g.count, children: (g.children||[]).filter(x=>!x.setting).map(toc) });
  return JSON.stringify({ tree, toc: toc(se.tocTreeModel.settingsTreeRoot || se.tocTreeModel._currentSearchModel || root), tocKeys: Object.keys(se.tocTreeModel), settings });
})()`);
writeFileSync(process.argv[3], out);
console.log(out.length);
c.close();
