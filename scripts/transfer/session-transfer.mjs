import { uiText } from "../core/localization.mjs";
import {
  MODULE_ID,
  TRANSFER_FORMAT_VERSION,
  WORLD_ROLES
} from "../core/constants.mjs";
import { SETTINGS } from "../downtime/constants.mjs";
import { rewardForLevel, rewardLevelForActor, selectedReward, sessionRewardDetails } from "../downtime/session-service.mjs";
import { deleteExistingDocument, deleteExistingEmbeddedDocuments } from "../core/document-operations.mjs?v=3.7.8-safe-documents-1";
import { migrateActiveEffectSource, migrateNestedActiveEffectSources } from "../core/active-effect-migration.mjs?v=3.7.8-standard-effects-2";
import { createSessionUserBundle, importUserBundle, applyUserAssignments, remapUserOwnership, knownUserMapping } from "./user-transfer.mjs";
import { reviewSessionUsers } from "./user-transfer-app.mjs";
import {
  createCompendiumBundle,
  exportCompendiumFolder,
  importCompendiumBundle,
  importCompendiumFolder
} from "./compendium-transfer.mjs?v=3.14.1-transfer-identities-10";

const SESSION_FORMAT = "tov-feuerschwinge-session";
const RESULT_FORMAT = "tov-feuerschwinge-session-result";
const ROLE_SETTING = "worldRole";
const WEAPON_SETTING = "weaponDefinitions";
const TRANSFER_FLAG = "transfer";

export async function recordSessionTransferDiagnostic(level, operation, error, context = {}) {
  const log = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTINGS.SESSION_TRANSFER_LOG) ?? { schemaVersion: 1, entries: [] });
  const entries = Array.isArray(log.entries) ? log.entries : [];
  entries.push({ timestamp: Date.now(), level, operation, message: String(error?.message ?? error ?? ""), context });
  log.schemaVersion = 1;
  log.entries = entries.slice(-50);
  await game.settings.set(MODULE_ID, SETTINGS.SESSION_TRANSFER_LOG, log);
}

export function sessionTransferDiagnostics() {
  const log = game.settings.get(MODULE_ID, SETTINGS.SESSION_TRANSFER_LOG) ?? {};
  return Array.isArray(log.entries) ? foundry.utils.deepClone(log.entries) : [];
}

function role() {
  return game.settings.get(MODULE_ID, ROLE_SETTING);
}

function assertGm() {
  if (!game.user.isGM) throw new Error(game.i18n.localize("TOVF.Session.Error.GMOnly"));
}

function valuesEqual(left, right) {
  if (typeof foundry.utils.equals === "function") return foundry.utils.equals(left, right);
  if (typeof foundry.utils.objectsEqual === "function") return foundry.utils.objectsEqual(left, right);
  return JSON.stringify(left) === JSON.stringify(right);
}

function removeProperty(object, path) {
  const remove = foundry.utils.deleteProperty ?? foundry.utils.unsetProperty;
  if (remove) return remove(object, path);
  const parts = path.split(".");
  const key = parts.pop();
  const parent = parts.reduce((value, part) => value?.[part], object);
  if (parent && key) delete parent[key];
}

function filenamePart(value) {
  return String(value ?? "session")
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function cleanForHash(value) {
  const data = foundry.utils.deepClone(value);
  delete data._id;
  delete data.folder;
  delete data.ownership;
  removeProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}`);
  const clean = entry => {
    if (Array.isArray(entry)) return entry.map(clean);
    if (!entry || typeof entry !== "object") return entry;
    return Object.fromEntries(Object.entries(entry)
      .filter(([key]) => key !== "_stats")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, clean(child)]));
  };
  return clean(data);
}

function normalizeLegacyActiveEffects(actorData) {
  return migrateNestedActiveEffectSources(actorData);
}

async function persistMigratedActiveEffectTypes(actor) {
  const persist = async parent => {
    const effects = parent.effects.map(effect => foundry.utils.deepClone(effect._source ?? effect.toObject()));
    const legacy = effects.filter(effect => effect.type === "standard");
    if (!legacy.length) return;
    for (const effect of effects) {
      if (effect.type === "standard") effect.type = "base";
    }
    try {
      await parent.update({ effects }, { diff: false, recursive: false });
    } catch (error) {
      console.warn(`${MODULE_ID} | Replacing legacy Active Effects as a collection failed; recreating them`, {
        parent: parent.uuid,
        error
      });
      const ids = parent.effects.map(effect => effect.id);
      if (ids.length) await deleteExistingEmbeddedDocuments(parent, "ActiveEffect", ids);
      if (effects.length) {
        await parent.createEmbeddedDocuments("ActiveEffect", effects, {
          keepId: true
        });
      }
    }
  };

  await persist(actor);
  for (const item of actor.items) await persist(item);
}

async function replaceActorFromSessionResult(actor, source) {
  const skipped = [];
  const data = normalizeLegacyActiveEffects(foundry.utils.deepClone(source));
  // Existing world items can still contain legacy "standard" effects. Cleaning
  // only the incoming data or a comparison clone leaves their stored sources
  // invalid when Foundry validates the subsequent Item update.
  await persistMigratedActiveEffectTypes(actor);
  const items = Array.isArray(data.items) ? data.items : [];
  const effects = Array.isArray(data.effects) ? data.effects : [];
  delete data.items;
  delete data.effects;
  data._id = actor.id;
  data.folder = actor.folder?.id ?? null;
  // Session-world user IDs must never replace the live world's ownership.
  data.ownership = foundry.utils.deepClone(actor.ownership);
  removeProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}.baselineHash`);
  await actor.update(data, { noHook: true });

  const reconcileItemEffects = async (item, incomingEffects) => {
    const incoming = incomingEffects.map(effect => migrateActiveEffectSource(foundry.utils.deepClone(effect)));
    const incomingById = new Map(incoming.map(effect => [String(effect._id ?? ""), effect]));
    const removed = item.effects.filter(effect => !incomingById.has(effect.id)).map(effect => effect.id);
    if (removed.length) await deleteExistingEmbeddedDocuments(item, "ActiveEffect", removed);
    for (const effectData of incoming) {
      const existing = item.effects.get(String(effectData._id ?? ""));
      if (existing) await existing.update(effectData, { diff: false, recursive: false });
      else await item.createEmbeddedDocuments("ActiveEffect", [effectData], { keepId: true });
    }
  };

  const reconcile = async (documentName, currentDocuments, incomingDocuments) => {
    const currentById = new Map(currentDocuments.map(document => [document.id, document]));
    const incomingById = new Map(incomingDocuments.map(document => [String(document._id ?? ""), document]));
    const removedIds = [...currentById.keys()].filter(id => !incomingById.has(id));
    for (const id of removedIds) {
      try {
        await deleteExistingEmbeddedDocuments(actor, documentName, [id]);
      } catch (error) {
        skipped.push({ documentName, id, action: "delete", error });
        console.warn(`${MODULE_ID} | Skipping failed session-result deletion`, { actor: actor.uuid, documentName, id, error });
      }
    }

    for (const incoming of incomingDocuments) {
      const existing = currentById.get(String(incoming._id ?? ""));
      if (!existing) continue;
      const current = normalizeLegacyActiveEffects(foundry.utils.deepClone(existing._source ?? existing.toObject()));
      if (await hashDocument(current) === await hashDocument(incoming)) continue;
      try {
        if (documentName === "Item") {
          const itemData = foundry.utils.deepClone(incoming);
          const itemEffects = Array.isArray(itemData.effects) ? itemData.effects : Object.values(itemData.effects ?? {});
          delete itemData.effects;
          await existing.update(itemData, { diff: false, recursive: false });
          await reconcileItemEffects(existing, itemEffects);
        } else {
          await existing.update(incoming, { diff: false, recursive: false });
        }
      } catch (error) {
        skipped.push({ documentName, id: existing.id, name: existing.name, action: "update", error });
        console.warn(`${MODULE_ID} | Skipping failed session-result update`, { actor: actor.uuid, document: existing.uuid, error });
      }
    }

    const additions = incomingDocuments.filter(document => !currentById.has(String(document._id ?? "")));
    if (!additions.length) return;
    if (documentName !== "Item") {
      for (const addition of additions) {
        try {
          await actor.createEmbeddedDocuments(documentName, [addition], { keepId: true });
        } catch (error) {
          skipped.push({ documentName, id: addition._id, name: addition.name, action: "create", error });
          console.warn(`${MODULE_ID} | Skipping failed session-result creation`, { actor: actor.uuid, documentName, data: addition, error });
        }
      }
      return;
    }
    const priority = item => item.type === "class" ? 0 : item.type === "subclass" ? 2 : 1;
    for (const item of additions.sort((left, right) => priority(left) - priority(right))) {
      try {
        await actor.createEmbeddedDocuments("Item", [item], { keepId: true });
      } catch (error) {
        skipped.push({ documentName, id: item._id, name: item.name, action: "create", error });
        console.warn(`${MODULE_ID} | Skipping failed session-result Item creation`, { actor: actor.uuid, item, error });
      }
    }
  };

  await reconcile("ActiveEffect", Array.from(actor.effects), effects);
  await reconcile("Item", Array.from(actor.items), items);
  return skipped;
}

async function hashDocument(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(cleanForHash(data)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function actorTransferId(actor) {
  return actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id
    ?? `world:${game.world.id}:Actor:${actor.id}`;
}

function originalActorIdFromTransferId(transferId) {
  const parts = String(transferId ?? "").split(":");
  const actorIndex = parts.lastIndexOf("Actor");
  return actorIndex >= 0 ? String(parts[actorIndex + 1] ?? "") : "";
}

async function createActorFromSessionResult(entry, userMapping = new Map()) {
  const data = normalizeLegacyActiveEffects(foundry.utils.deepClone(entry.data));
  data.ownership = remapUserOwnership(data.ownership, userMapping);
  const originalId = originalActorIdFromTransferId(entry.transferId);
  const canRestoreId = /^[A-Za-z0-9]{16}$/.test(originalId) && !game.actors.has(originalId);
  if (canRestoreId) data._id = originalId;
  else delete data._id;
  const rootId = configuredActorRootId();
  data.folder = rootId && game.folders.get(rootId)?.type === "Actor" ? rootId : null;
  foundry.utils.setProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}.id`, entry.transferId);
  removeProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}.baselineHash`);
  return Actor.create(data, { keepId: canRestoreId });
}

function folderParentId(folder) {
  return typeof folder?.folder === "string" ? folder.folder : folder?.folder?.id ?? null;
}

function configuredActorRootId() {
  const configured = game.settings.get(MODULE_ID, SETTINGS.PLAYER_ACTOR_FOLDERS) ?? {};
  return String(configured.folderId ?? configured.folderIds?.[0] ?? "");
}

function actorFolderTransferId(folder) {
  return folder.getFlag(MODULE_ID, TRANSFER_FLAG)?.id
    ?? `world:${game.world.id}:ActorFolder:${folder.id}`;
}

function descendantsOf(rootIds) {
  const included = new Set(rootIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of game.folders.filter(folder => folder.type === "Actor")) {
      if (included.has(folder.id) || !included.has(folderParentId(folder))) continue;
      included.add(folder.id);
      changed = true;
    }
  }
  return included;
}

function personalFolderFor(actor, rootId) {
  if (!rootId || !actor.folder) return null;
  let folder = actor.folder;
  const visited = new Set();
  while (folder && !visited.has(folder.id)) {
    visited.add(folder.id);
    const parentId = folderParentId(folder);
    if (parentId === rootId) return folder;
    if (folder.id === rootId) return null;
    folder = parentId ? game.folders.get(parentId) : null;
  }
  return null;
}

function actorIsWithinRoot(actor, rootId) {
  if (!rootId) return true;
  let folder = actor.folder;
  const visited = new Set();
  while (folder && !visited.has(folder.id)) {
    if (folder.id === rootId) return true;
    visited.add(folder.id);
    folder = game.folders.get(folderParentId(folder));
  }
  return false;
}

function participantForExportedActor(actor, participants, rootId) {
  const direct = participants.find(participant => participant.id === actor.id);
  if (direct) return direct;

  const folderMatches = participants.filter(participant => (
    participant.folder && actorIsWithinRoot(actor, participant.folder.id)
  ));
  if (folderMatches.length === 1) return folderMatches[0];

  return participants.find(participant => {
    const personalFolder = personalFolderFor(participant, rootId);
    return personalFolder && actorIsWithinRoot(actor, personalFolder.id);
  }) ?? null;
}

function resolveActorScope(selectedActors, rootId, {
  includeFolders = true,
  includeFolderActors = true,
  selectedFolderIds = null
} = {}) {
  const personalRoots = includeFolders && selectedFolderIds === null
    ? new Set(selectedActors.map(actor => personalFolderFor(actor, rootId)?.id).filter(Boolean))
    : new Set();
  const folderIds = selectedFolderIds === null
    ? descendantsOf(personalRoots)
    : new Set(selectedFolderIds);
  if (selectedFolderIds === null && includeFolders && game.folders.get(rootId)?.type === "Actor" && selectedActors.some(actor => (
    actor.folder?.id === rootId || personalFolderFor(actor, rootId)
  ))) folderIds.add(rootId);
  const actors = new Map(selectedActors.map(actor => [actor.id, actor]));
  if (includeFolderActors) {
    for (const actor of game.actors) {
      if (actor.folder && folderIds.has(actor.folder.id)) actors.set(actor.id, actor);
    }
  }
  return { actors: [...actors.values()], folderIds };
}

function includeTokenPresetActorDependencies(actors) {
  const included = new Map(actors.map(actor => [actor.id, actor]));
  const pending = [...included.values()];
  for (let index = 0; index < pending.length; index++) {
    const presets = pending[index].getFlag(MODULE_ID, "tokenPresets");
    if (!Array.isArray(presets)) continue;
    for (const preset of presets) {
      const referenced = game.actors.get(String(preset?.actorId ?? ""));
      if (!referenced || included.has(referenced.id)) continue;
      included.set(referenced.id, referenced);
      pending.push(referenced);
    }
  }
  return [...included.values()];
}

function resolveExportPreviewScope(selectedActors, includeFolders) {
  const actors = new Map(selectedActors.map(actor => [actor.id, actor]));
  if (!includeFolders) return { actors: [...actors.values()], folderIds: new Set() };

  const parentFolderIds = new Set(selectedActors.map(actor => actor.folder?.id).filter(Boolean));
  const folderIds = descendantsOf(parentFolderIds);
  for (const parentId of parentFolderIds) folderIds.delete(parentId);
  for (const actor of game.actors) {
    if (actor.folder && folderIds.has(actor.folder.id)) actors.set(actor.id, actor);
  }
  return { actors: [...actors.values()], folderIds };
}

function actorFolderPath(folder) {
  const names = [];
  const visited = new Set();
  while (folder && !visited.has(folder.id)) {
    names.unshift(folder.name);
    visited.add(folder.id);
    folder = game.folders.get(folderParentId(folder));
  }
  return names.join(" / ");
}

async function chooseExportActors(actors, folderIds, selectedActorIds) {
  const selectedIds = new Set(selectedActorIds);
  const rows = actors
    .filter(actor => selectedIds.has(actor.id))
    .sort((left, right) => left.name.localeCompare(right.name, game.i18n.lang));
  const folders = [...folderIds]
    .map(id => game.folders.get(id))
    .filter(Boolean)
    .sort((left, right) => actorFolderPath(left).localeCompare(actorFolderPath(right), game.i18n.lang));
  const content = `<p>${game.i18n.localize("TOVF.Session.ExportPreviewHint")}</p>
    <div class="tovf-actor-list">${rows.map(actor => `
      <label>
        <input type="checkbox" name="actors" value="${foundry.utils.escapeHTML(actor.id)}" checked>
        <img src="${foundry.utils.escapeHTML(actor.img ?? "icons/svg/mystery-man.svg")}" alt="">
        <span>${foundry.utils.escapeHTML(actor.name)}</span>
      </label>`).join("")}</div>
    ${folders.length ? `<h3>${game.i18n.localize("TOVF.Session.ExportFolders")}</h3>
      <div class="tovf-actor-list">${folders.map(folder => `
        <label>
          <input type="checkbox" name="folders" value="${foundry.utils.escapeHTML(folder.id)}" checked>
          <i class="fa-solid fa-folder" inert></i>
          <span>${foundry.utils.escapeHTML(actorFolderPath(folder))}</span>
        </label>`).join("")}</div>` : ""}`;
  return foundry.applications.api.DialogV2.wait({
    window: { title: game.i18n.localize("TOVF.Session.ExportPreviewTitle") },
    position: { width: 680 },
    content,
    buttons: [{
      action: "export",
      label: game.i18n.localize("TOVF.Session.Primary.ExportAction"),
      icon: "fa-solid fa-download",
      default: true,
      callback: (_event, button) => ({
        actorIds: Array.from(button.form.querySelectorAll('[name="actors"]:checked'), input => input.value),
        folderIds: Array.from(button.form.querySelectorAll('[name="folders"]:checked'), input => input.value)
      })
    }, {
      action: "cancel",
      label: game.i18n.localize("Cancel"),
      callback: () => null
    }],
    rejectClose: false
  });
}

function exportActorFolders(folderIds) {
  return [...folderIds].map(id => game.folders.get(id)).filter(Boolean).map(folder => ({
    sourceId: folder.id,
    transferId: actorFolderTransferId(folder),
    parentId: folderIds.has(folderParentId(folder)) ? folderParentId(folder) : null,
    data: {
      name: folder.name,
      color: folder.color,
      sorting: folder.sorting,
      sort: folder.sort
    }
  }));
}

function findMacroReferences(value, result = new Set()) {
  if (Array.isArray(value)) {
    for (const entry of value) findMacroReferences(entry, result);
    return result;
  }
  if (!value || typeof value !== "object") return result;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "macroUuid" && typeof entry === "string" && entry.trim()) result.add(entry.trim());
    else findMacroReferences(entry, result);
  }
  return result;
}

function replaceReferences(value, replacements) {
  if (Array.isArray(value)) return value.map(entry => replaceReferences(entry, replacements));
  if (!value || typeof value !== "object") return replacements.get(value) ?? value;
  for (const [key, entry] of Object.entries(value)) value[key] = replaceReferences(entry, replacements);
  return value;
}

async function exportReferencedMacros(actors, definitions) {
  const references = findMacroReferences(definitions);
  for (const actor of actors) findMacroReferences(actor.toObject(), references);
  const byUuid = new Map();
  for (const reference of references) {
    const macro = await fromUuid(reference).catch(() => null)
      ?? game.macros.get(reference);
    if (!(macro instanceof Macro)) continue;
    let entry = byUuid.get(macro.uuid);
    if (!entry) {
      const data = macro.toObject();
      foundry.utils.setProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}`, {
        id: `Macro:${macro.uuid}`
      });
      entry = { sourceUuid: macro.uuid, sourceReferences: [], data };
      byUuid.set(macro.uuid, entry);
    }
    entry.sourceReferences.push(reference);
  }
  return [...byUuid.values()];
}

async function importMacros(entries = []) {
  const replacements = new Map();
  const createdUuids = [];
  const existing = new Map(game.macros.map(macro => [
    macro.getFlag(MODULE_ID, TRANSFER_FLAG)?.id,
    macro
  ]).filter(([id]) => id));
  for (const entry of entries) {
    const data = foundry.utils.deepClone(entry.data);
    delete data._stats;
    data.folder = null;
    const id = foundry.utils.getProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}.id`);
    let macro = existing.get(id);
    if (macro) {
      data._id = macro.id;
      await macro.update(data, { diff: false, recursive: false });
    } else {
      delete data._id;
      macro = await Macro.create(data);
      createdUuids.push(macro.uuid);
    }
    replacements.set(entry.sourceUuid, macro.uuid);
    for (const reference of entry.sourceReferences ?? []) replacements.set(reference, macro.uuid);
  }
  return { replacements, createdUuids };
}

function baseMetadata() {
  return {
    exportedAt: new Date().toISOString(),
    sourceWorld: game.world.id,
    sourceWorldName: game.world.title,
    system: game.system.id,
    systemVersion: game.system.version,
    foundryVersion: game.version,
    moduleVersion: game.modules.get(MODULE_ID)?.version
  };
}

function validatePackage(bundle, expectedFormat) {
  if (bundle?.format !== expectedFormat || bundle.formatVersion !== TRANSFER_FORMAT_VERSION) {
    throw new Error(game.i18n.localize("TOVF.Session.Error.Format"));
  }
  if (bundle.metadata?.system !== game.system.id) {
    throw new Error(game.i18n.format("TOVF.Session.Error.System", { system: bundle.metadata?.system }));
  }
  if (!Array.isArray(bundle.actors)) throw new Error(game.i18n.localize("TOVF.Session.Error.Content"));
}

function configuredSessionScenes() {
  const configured = game.settings.get(MODULE_ID, SETTINGS.SESSION_TRANSFER_SCENES)?.scenes ?? [];
  return configured.map(entry => ({
    scene: game.scenes.get(String(entry.sceneId ?? "")),
    tokenIds: new Set(entry.tokenIds ?? [])
  })).filter(entry => entry.scene && entry.tokenIds.size);
}

function exportConfiguredScenes() {
  return configuredSessionScenes().map(({ scene, tokenIds }) => {
    const data = foundry.utils.deepClone(scene.toObject());
    delete data._id;
    delete data._stats;
    data.tokens = (data.tokens ?? []).filter(token => tokenIds.has(String(token._id ?? token.id ?? "")));
    return { sourceId: scene.id, data };
  });
}

async function importSessionScenes(entries = [], importId = "") {
  const imported = [];
  for (const entry of entries) {
    const data = foundry.utils.deepClone(entry.data ?? {});
    if (!data.name || !Array.isArray(data.tokens)) continue;
    delete data._id;
    delete data._stats;
    data.folder = null;
    foundry.utils.setProperty(data, `flags.${MODULE_ID}.sessionImportId`, importId);
    const scene = await Scene.create(data);
    imported.push(scene.uuid);
  }
  return imported;
}

export async function exportSession(actorIds, {
  actorRootId = configuredActorRootId(),
  compendiumFolderId = null,
  includeFolders = true,
  includeTransferScenes = true,
  session = null
} = {}) {
  assertGm();
  if (role() !== WORLD_ROLES.PRIMARY) throw new Error(game.i18n.localize("TOVF.Session.Error.PrimaryOnly"));
  const selectedActors = [...new Set(actorIds)].map(id => game.actors.get(id)).filter(actor => actor?.type === "pc");
  if (!selectedActors.length) throw new Error(game.i18n.localize("TOVF.Session.Error.NoActors"));
  const previewScope = resolveExportPreviewScope(selectedActors, includeFolders);
  const selection = await chooseExportActors(
    previewScope.actors, previewScope.folderIds, selectedActors.map(actor => actor.id)
  );
  if (!selection) return;
  const chosenActors = selection.actorIds.map(id => game.actors.get(id)).filter(actor => actor?.type === "pc");
  if (!chosenActors.length) throw new Error(game.i18n.localize("TOVF.Session.Error.NoActors"));
  const scope = resolveActorScope(chosenActors, actorRootId, {
    includeFolders,
    includeFolderActors: includeFolders,
    selectedFolderIds: includeFolders ? selection.folderIds : []
  });
  const folderIds = scope.folderIds;
  const actors = includeTokenPresetActorDependencies(scope.actors);

  const definitions = foundry.utils.deepClone(game.settings.get(MODULE_ID, WEAPON_SETTING));
  const actorEntries = [];
  for (const actor of actors) {
    const participant = participantForExportedActor(actor, chosenActors, actorRootId);
    const data = normalizeLegacyActiveEffects(actor.toObject());
    const baselineHash = await hashDocument(data);
    foundry.utils.setProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}`, {
      id: actorTransferId(actor),
      baselineHash,
      sourceWorld: game.world.id
    });
    actorEntries.push({
      transferId: actorTransferId(actor),
      baselineHash,
      sourceFolderId: folderIds.has(actor.folder?.id) ? actor.folder.id : null,
      participantTransferId: participant ? actorTransferId(participant) : null,
      sessionParticipant: chosenActors.some(chosen => chosen.id === actor.id),
      selected: true,
      data
    });
  }
  const macros = await exportReferencedMacros(actors, definitions);
  const actorFolders = exportActorFolders(folderIds);
  const scenes = includeTransferScenes ? exportConfiguredScenes() : [];
  const compendiums = compendiumFolderId ? await createCompendiumBundle(compendiumFolderId) : null;
  const rewardColumns = Array.isArray(session?.rewardColumns) ? session.rewardColumns.map(Number) : null;
  const incidentalGains = [];
  for (const actor of chosenActors) {
    const reward = selectedReward(rewardForLevel(rewardLevelForActor(actor)), rewardColumns);
    const regularGold = (await sessionRewardDetails(reward, 1)).gold;
    incidentalGains.push({
      transferId: actorTransferId(actor),
      actorName: actor.name,
      regularGold,
      budget: Math.round(regularGold * 10) / 100
    });
  }
  const bundle = {
    format: SESSION_FORMAT,
    formatVersion: TRANSFER_FORMAT_VERSION,
    metadata: baseMetadata(),
    configuration: { weaponDefinitions: definitions },
    macros,
    actorFolders,
    scenes,
    actors: actorEntries,
    users: createSessionUserBundle(actors, chosenActors),
    compendiums,
    session: session ? {
      id: String(session.id ?? foundry.utils.randomID()),
      title: String(session.title ?? ""),
      summary: String(session.summary ?? ""),
      participantTransferIds: chosenActors.map(actorTransferId),
      incidentalGains
    } : null
  };
  foundry.utils.saveDataToFile(
    JSON.stringify(bundle, null, 2),
    "application/json",
    `SESSION_tov-feuerschwinge-${filenamePart(session?.title || game.world.title)}-${bundle.metadata.exportedAt.slice(0, 10)}.json`
  );
  ui.notifications.info(game.i18n.format("TOVF.Session.ExportComplete", { count: actors.length }));
  return bundle;
}

async function synchronizeActorFolders(entries = [], sessionRootId = null) {
  const byTransferId = new Map(game.folders.filter(folder => folder.type === "Actor" && !sessionRootId).map(folder => [
    folder.getFlag(MODULE_ID, TRANSFER_FLAG)?.id,
    folder
  ]).filter(([id]) => id));
  const mapping = new Map();
  const createdIds = [];
  const pending = [...entries];
  while (pending.length) {
    const index = pending.findIndex(entry => !entry.parentId || mapping.has(entry.parentId));
    if (index < 0) throw new Error(game.i18n.localize("TOVF.Session.Error.FolderTree"));
    const entry = pending.splice(index, 1)[0];
    const parent = entry.parentId ? mapping.get(entry.parentId) : sessionRootId;
    let folder = byTransferId.get(entry.transferId);
    folder ??= game.folders.find(candidate => candidate.type === "Actor"
      && candidate.name === entry.data.name
      && folderParentId(candidate) === parent);
    const data = {
      ...foundry.utils.deepClone(entry.data),
      type: "Actor",
      folder: parent,
      flags: { [MODULE_ID]: { [TRANSFER_FLAG]: { id: entry.transferId } } }
    };
    if (folder) await folder.update(data);
    else {
      folder = await foundry.documents.Folder.implementation.create(data);
      createdIds.push(folder.id);
    }
    mapping.set(entry.sourceId, folder.id);
  }
  return { mapping, createdIds };
}

async function createSessionParticipantFolders(bundle, sessionRootId) {
  const participantIds = new Set([
    ...(bundle.session?.participantTransferIds ?? []),
    ...bundle.actors.filter(entry => entry.sessionParticipant).map(entry => entry.transferId)
  ]);
  const extrasFolders = new Map();
  const extrasFolderMappings = new Map();
  const createdIds = [];
  const folderEntries = new Map((bundle.actorFolders ?? []).map(entry => [entry.sourceId, entry]));
  for (const transferId of participantIds) {
    const entry = bundle.actors.find(actor => actor.transferId === transferId);
    if (!entry) continue;
    const hasExtras = bundle.actors.some(actor => (
      actor.participantTransferId === transferId && actor.transferId !== transferId
    ));
    if (!hasExtras) continue;
    const extrasFolder = await foundry.documents.Folder.implementation.create({
      name: `${String(entry.data?.name || game.i18n.localize("DOWNTIME_MANAGER.Session.Untitled"))} Extras`,
      type: "Actor",
      folder: sessionRootId,
      flags: { [MODULE_ID]: { sessionImport: { participantTransferId: transferId, extras: true } } }
    });
    extrasFolders.set(transferId, extrasFolder.id);
    createdIds.push(extrasFolder.id);

    const relevantFolderIds = new Set(bundle.actors
      .filter(actor => !actor.sessionParticipant && actor.participantTransferId === transferId)
      .map(actor => actor.sourceFolderId)
      .filter(Boolean));
    for (const sourceId of [...relevantFolderIds]) {
      let folderEntry = folderEntries.get(sourceId);
      const visited = new Set();
      while (folderEntry?.parentId && !visited.has(folderEntry.parentId)) {
        visited.add(folderEntry.parentId);
        relevantFolderIds.add(folderEntry.parentId);
        folderEntry = folderEntries.get(folderEntry.parentId);
      }
    }
    const relevantEntries = (bundle.actorFolders ?? []).filter(folder => relevantFolderIds.has(folder.sourceId));
    const { mapping, createdIds: nestedIds } = await synchronizeActorFolders(relevantEntries, extrasFolder.id);
    extrasFolderMappings.set(transferId, mapping);
    createdIds.push(...nestedIds);
  }
  return { extrasFolders, extrasFolderMappings, createdIds };
}

async function updateOrCreateActor(entry, replacements, folderMapping = new Map(), sessionRootId = null, targetFolderId = undefined, userMapping = new Map(), importId = "") {
  const data = normalizeLegacyActiveEffects(
    replaceReferences(foundry.utils.deepClone(entry.data), replacements)
  );
  data.folder = targetFolderId ?? folderMapping.get(entry.sourceFolderId) ?? sessionRootId;
  data.ownership = remapUserOwnership(data.ownership, userMapping);
  foundry.utils.setProperty(data, `flags.${MODULE_ID}.${TRANSFER_FLAG}.baselineHash`, entry.baselineHash);
  foundry.utils.setProperty(data, `flags.${MODULE_ID}.sessionImportId`, importId);
  const target = game.actors.find(actor =>
    actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id === entry.transferId
  );
  if (target) {
    await persistMigratedActiveEffectTypes(target);
    await target.importFromJSON(JSON.stringify(data));
    return { operation: "update", actor: target, transferId: entry.transferId };
  }
  const sourceId = String(data._id ?? "");
  const canRestoreId = /^[A-Za-z0-9]{16}$/.test(sourceId) && !game.actors.has(sourceId);
  if (!canRestoreId) delete data._id;
  const actor = await Actor.create(data, { keepId: canRestoreId });
  return { operation: "create", actor, transferId: entry.transferId };
}

async function remapImportedTokenPresetActors(entries, importedRows) {
  const targetsByTransferId = new Map(game.actors.map(actor => [
    actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id,
    actor
  ]).filter(([transferId]) => transferId));
  const sourceToTarget = new Map();
  for (const entry of entries) {
    const target = targetsByTransferId.get(entry.transferId);
    if (target && entry.data?._id) sourceToTarget.set(String(entry.data._id), target.id);
  }
  for (const row of importedRows) {
    const presets = row.actor.getFlag(MODULE_ID, "tokenPresets");
    if (!Array.isArray(presets)) continue;
    const remapped = presets.map(preset => ({
      ...preset,
      actorId: sourceToTarget.get(String(preset?.actorId ?? "")) ?? String(preset?.actorId ?? "")
    }));
    if (JSON.stringify(remapped) !== JSON.stringify(presets)) {
      await row.actor.setFlag(MODULE_ID, "tokenPresets", remapped);
    }
  }
}

async function remapImportedSummonOrigins(entries) {
  if (game.system.id !== "black-flag") return;
  const targetsByTransferId = new Map(game.actors.map(actor => [
    actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id,
    actor
  ]).filter(([transferId]) => transferId));
  const sourceToTargetId = new Map(entries.map(entry => {
    const sourceId = String(entry.data?._id ?? "");
    const targetId = targetsByTransferId.get(entry.transferId)?.id ?? "";
    return [sourceId, targetId];
  }).filter(([sourceId, targetId]) => sourceId && targetId));

  for (const entry of entries) {
    const actor = targetsByTransferId.get(entry.transferId);
    if (!actor?.getFlag(game.system.id, "summonedCopy")) continue;
    const origin = String(actor.getFlag(game.system.id, "summon.origin") ?? "");
    const match = origin.match(/^Actor\.([^.]+)(\.Item\..+)$/);
    const targetActorId = sourceToTargetId.get(match?.[1]);
    if (!targetActorId) continue;
    const remapped = `Actor.${targetActorId}${match[2]}`;
    if (remapped !== origin) {
      await actor.update({ [`flags.${game.system.id}.summon.origin`]: remapped });
    }
  }
}

export async function importSession(file) {
  assertGm();
  if (role() !== WORLD_ROLES.SESSION) throw new Error(game.i18n.localize("TOVF.Session.Error.SessionOnly"));
  if (!file) throw new Error(game.i18n.localize("TOVF.Session.Error.FileMissing"));
  const bundle = JSON.parse(await foundry.utils.readTextFromFile(file));
  validatePackage(bundle, SESSION_FORMAT);
  const history = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY) ?? { schemaVersion: 1, entries: [] });
  history.entries = Array.isArray(history.entries) ? history.entries : [];
  const existingImport = bundle.session?.id ? history.entries.find(entry => !entry.cleaned && entry.sessionId === bundle.session.id) : null;
  const isUpdate = Boolean(existingImport);
  const importId = existingImport?.importId ?? foundry.utils.randomID();

  const accepted = await foundry.applications.api.DialogV2.confirm({
    window: { title: game.i18n.localize("TOVF.Session.ImportConfirmTitle") },
    content: `<p>${game.i18n.format("TOVF.Session.ImportPreview", {
      count: bundle.actors.length,
      source: foundry.utils.escapeHTML(bundle.metadata.sourceWorldName ?? bundle.metadata.sourceWorld)
    })}</p>${bundle.session?.incidentalGains?.length ? `<h3>${game.i18n.localize("TOVF.Session.Incidental.Title")}</h3><ul>${bundle.session.incidentalGains.map(entry => `<li><strong>${foundry.utils.escapeHTML(entry.actorName)}</strong>: ${new Intl.NumberFormat(game.i18n.lang, { maximumFractionDigits: 2 }).format(Number(entry.budget) || 0)} ${game.i18n.localize("DOWNTIME_MANAGER.Currency.GP")}</li>`).join("")}</ul><details><summary>${game.i18n.localize("TOVF.Session.Incidental.ShowRules")}</summary><p>${game.i18n.localize("TOVF.Session.Incidental.Rules")}</p><p><strong>${game.i18n.localize("TOVF.Session.Incidental.Exception")}</strong></p></details>` : ""}`,
    yes: { label: game.i18n.localize("TOVF.Session.ImportAction") },
    no: { label: game.i18n.localize("Cancel") }
  });
  if (!accepted) return;

  let userImport = null;
  let actorUserChoices = {};
  const hasUnassignedParticipants = bundle.actors.some(entry => entry.sessionParticipant
    && !bundle.users?.actors?.some(actor => actor.id === entry.transferId && actor.ownership?.length)
    && !bundle.users?.users?.some(user => user.character?.id === entry.transferId));
  if (bundle.users?.users?.length || hasUnassignedParticipants) {
    const selection = await reviewSessionUsers(bundle.users, bundle.actors);
    if (!selection || selection.cancel) return;
    if (!selection.skip) {
      actorUserChoices = selection.actorUserChoices ?? {};
      if (bundle.users?.users?.length) userImport = await importUserBundle(bundle.users, { choices: selection.choices, applyActors: false, sessionPlayers: true });
    }
  }
  const userMapping = userImport?.mapping ?? knownUserMapping(bundle.users);
  const importedWeaponDefinitions = bundle.configuration?.weaponDefinitions ?? {
    properties: [],
    options: []
  };
  const weaponDefinitionsChanged = !valuesEqual(
    game.settings.get(MODULE_ID, WEAPON_SETTING),
    importedWeaponDefinitions
  );
  if (weaponDefinitionsChanged) await game.settings.set(MODULE_ID, WEAPON_SETTING, importedWeaponDefinitions);
  let sessionRoot = isUpdate ? game.folders.get(existingImport.importedContent?.sessionRootFolderId) : null;
  sessionRoot ??= await foundry.documents.Folder.implementation.create({
    name: String(bundle.session?.title || game.i18n.localize("DOWNTIME_MANAGER.Session.Untitled")),
    type: "Actor",
    folder: null,
    flags: { [MODULE_ID]: { sessionImport: { id: bundle.session?.id ?? foundry.utils.randomID() } } }
  });
  if (isUpdate && bundle.session?.title && sessionRoot.name !== bundle.session.title) await sessionRoot.update({ name: bundle.session.title });
  const { replacements } = isUpdate ? { replacements: new Map() } : await importMacros(bundle.macros);
  const hasParticipantAssignments = bundle.actors.some(entry => entry.participantTransferId);
  let folderMapping = new Map();
  let actorFolderIds = [];
  let extrasFolders = new Map();
  let extrasFolderMappings = new Map();
  if (hasParticipantAssignments && !isUpdate) {
    ({ extrasFolders, extrasFolderMappings, createdIds: actorFolderIds } = await createSessionParticipantFolders(bundle, sessionRoot.id));
  } else if (!isUpdate) {
    ({ mapping: folderMapping, createdIds: actorFolderIds } = await synchronizeActorFolders(bundle.actorFolders, sessionRoot.id));
  }
  actorFolderIds.push(sessionRoot.id);
  const counts = { create: 0, update: 0 };
  const importedRows = [];
  const entriesToImport = isUpdate ? bundle.actors.filter(entry => !game.actors.some(actor => actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id === entry.transferId)) : bundle.actors;
  for (const entry of entriesToImport) {
    const targetFolderId = hasParticipantAssignments
      ? (entry.sessionParticipant
          ? sessionRoot.id
          : extrasFolderMappings.get(entry.participantTransferId)?.get(entry.sourceFolderId)
            ?? extrasFolders.get(entry.participantTransferId)
            ?? sessionRoot.id)
      : undefined;
    const row = await updateOrCreateActor(entry, replacements, folderMapping, sessionRoot.id, targetFolderId, userMapping, importId);
    counts[row.operation]++;
    importedRows.push(row);
  }
  if (userImport) {
    const actorMap = new Map(game.actors.map(a => [a.getFlag(MODULE_ID, TRANSFER_FLAG)?.id, a]));
    await applyUserAssignments(bundle.users, userImport.identityMap, actorMap, { sessionPlayers: true });
  }
  for (const [transferId, userId] of Object.entries(actorUserChoices)) {
    if (!userId) continue;
    const actor = game.actors.find(candidate => candidate.getFlag(MODULE_ID, TRANSFER_FLAG)?.id === transferId);
    const user = game.users.get(userId);
    if (!actor || !user) continue;
    await actor.update({ [`ownership.${user.id}`]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
    if (!user.character) await user.update({ character: actor.id });
  }
  await remapImportedTokenPresetActors(bundle.actors, importedRows);
  await remapImportedSummonOrigins(bundle.actors);
  const importedSceneUuids = isUpdate ? [] : await importSessionScenes(bundle.scenes, importId);
  if (bundle.compendiums && !isUpdate) await importCompendiumBundle(bundle.compendiums, null, { confirm: false });
  const importedActorUuids = game.actors
    .filter(actor => bundle.actors.some(entry => entry.transferId === actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id))
    .map(actor => actor.uuid);
  const importedActorIds = new Set(importedActorUuids.map(uuid => uuid.split(".").at(-1)));
  const importedActors = [...importedActorIds].map(id => game.actors.get(id)).filter(Boolean);
  const mappedUserIds = new Set(userImport?.identityMap.values() ?? []);
  const importedUserIds = game.users.filter(user => user.getFlag(MODULE_ID, "sessionImportedUser") && (
    mappedUserIds.has(user.id)
    || importedActorIds.has(String(user.character?.id ?? user.character ?? ""))
    || importedActors.some(actor => actor.testUserPermission(user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER))
  )).map(user => user.id);
  for (const id of importedUserIds) {
    const user = game.users.get(id);
    const importIds = new Set(user.getFlag(MODULE_ID, "sessionImportIds") ?? []);
    importIds.add(importId);
    await user.setFlag(MODULE_ID, "sessionImportIds", [...importIds]);
  }
  const importedContent = { actorUuids: [...new Set([...(existingImport?.importedContent?.actorUuids ?? []), ...importedActorUuids])], actorFolderIds: [...new Set([...(existingImport?.importedContent?.actorFolderIds ?? []), ...actorFolderIds])], sessionRootFolderId: sessionRoot.id, userIds: [...new Set([...(existingImport?.importedContent?.userIds ?? []), ...importedUserIds])], sceneUuids: [...new Set([...(existingImport?.importedContent?.sceneUuids ?? []), ...importedSceneUuids])] };
  history.schemaVersion = 1;
  history.entries = Array.isArray(history.entries) ? history.entries : [];
  const historyEntry = {
    importId,
    sessionId: bundle.session?.id ?? "",
    title: String(bundle.session?.title || sessionRoot.name),
    sourceWorld: bundle.metadata.sourceWorldName ?? bundle.metadata.sourceWorld,
    importedAt: Date.now(),
    importedContent
  };
  if (existingImport) Object.assign(existingImport, historyEntry, { updatedAt: Date.now() });
  else history.entries.push(historyEntry);
  await game.settings.set(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY, history);
  if (bundle.session?.id) {
    const participantIds = new Set(bundle.session.participantTransferIds ?? []);
    const actorUuids = game.actors
      .filter(actor => participantIds.has(actor.getFlag(MODULE_ID, TRANSFER_FLAG)?.id))
      .map(actor => actor.uuid);
    await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_SESSION, {
      id: bundle.session.id,
      importId,
      title: bundle.session.title,
      summary: bundle.session.summary,
      actorUuids,
      participantTransferIds: [...participantIds],
      sourceWorld: bundle.metadata.sourceWorldName ?? bundle.metadata.sourceWorld,
      incidentalGains: foundry.utils.deepClone(bundle.session.incidentalGains ?? []),
      importedContent,
      startedAt: Date.now(),
      status: "imported"
    });
  }
  ui.notifications.info(game.i18n.format(isUpdate ? "TOVF.Session.ImportUpdated" : "TOVF.Session.ImportComplete", counts));
  if (isUpdate) await recordSessionTransferDiagnostic("warning", "import-update", "Existing session content was preserved; only missing participants were added.", { sessionId: bundle.session?.id, addedParticipants: counts.create });
  if (weaponDefinitionsChanged) SettingsConfig.reloadConfirm({ world: true });
}

export function sessionImportHistory() {
  const history = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY) ?? { schemaVersion: 1, entries: [] });
  history.entries = Array.isArray(history.entries) ? history.entries : [];
  const known = new Set(history.entries.map(entry => entry.importId).filter(Boolean));
  const actorsByImport = new Map();
  for (const actor of game.actors) {
    const importId = String(actor.getFlag(MODULE_ID, "sessionImportId") ?? "");
    if (!importId || known.has(importId)) continue;
    if (!actorsByImport.has(importId)) actorsByImport.set(importId, []);
    actorsByImport.get(importId).push(actor);
  }
  for (const [importId, actors] of actorsByImport) {
    const root = game.folders.find(folder => folder.type === "Actor"
      && actors.some(actor => actor.folder?.ancestors?.some(ancestor => ancestor.id === folder.id)
        || actor.folder?.id === folder.id)
      && folder.getFlag(MODULE_ID, "sessionImport")?.id);
    const folderIds = game.folders.filter(folder => folder.type === "Actor" && (
      folder.id === root?.id || folder.ancestors?.some(ancestor => ancestor.id === root?.id)
    )).map(folder => folder.id);
    const actorIds = new Set(actors.map(actor => actor.id));
    const users = game.users.filter(user => user.getFlag(MODULE_ID, "sessionImportedUser") && (
      (user.getFlag(MODULE_ID, "sessionImportIds") ?? []).includes(importId)
      || actorIds.has(String(user.character?.id ?? user.character ?? ""))
      || actors.some(actor => actor.testUserPermission(user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER))
    ));
    history.entries.push({
      importId,
      sessionId: String(root?.getFlag(MODULE_ID, "sessionImport")?.id ?? ""),
      title: root?.name ?? `Import ${importId}`,
      sourceWorld: "",
      importedAt: Math.min(...actors.map(actor => Number(actor._stats?.createdTime) || Date.now())),
      recovered: true,
      importedContent: {
        actorUuids: actors.map(actor => actor.uuid),
        actorFolderIds: folderIds,
        sessionRootFolderId: root?.id ?? null,
        userIds: users.map(user => user.id)
      }
    });
  }
  return history.entries;
}

export async function cleanupSessionImport(importId = "") {
  assertGm();
  if (role() !== WORLD_ROLES.SESSION) throw new Error(game.i18n.localize("TOVF.Session.Error.SessionOnly"));
  const active = game.settings.get(MODULE_ID, SETTINGS.ACTIVE_SESSION) ?? {};
  const history = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY) ?? { schemaVersion: 1, entries: [] });
  history.entries = Array.isArray(history.entries) ? history.entries : [];
  const effectiveEntries = sessionImportHistory();
  const historyEntry = importId ? effectiveEntries.find(entry => entry.importId === importId) : null;
  const targetImportId = historyEntry?.importId ?? active.importId ?? "";
  const manifest = historyEntry?.importedContent ?? active.importedContent ?? {};
  const actorUuids = [...new Set(manifest.actorUuids ?? [])];
  const cleanup = await foundry.applications.api.DialogV2.wait({
    window: { title: game.i18n.localize("DOWNTIME_MANAGER.Session.Workflow.Cleanup") },
    position: { width: 620 },
    content: `<p>${game.i18n.format("DOWNTIME_MANAGER.Session.Workflow.CleanupConfirm", {
      actors: actorUuids.length
    })}</p><label class="checkbox"><input type="checkbox" name="actors" checked> ${game.i18n.localize("TOVF.Session.Cleanup.Actors")}</label><label class="checkbox"><input type="checkbox" name="users" checked> ${game.i18n.localize("TOVF.Session.Cleanup.Users")}</label><label class="checkbox"><input type="checkbox" name="scenes" checked> ${game.i18n.localize("TOVF.Session.Cleanup.Scenes")}</label>`,
    buttons: [{ action: "cleanup", label: game.i18n.localize("DOWNTIME_MANAGER.Session.Workflow.Cleanup"), default: true, callback: (_event, button) => ({ actors: button.form.elements.actors.checked, users: button.form.elements.users.checked, scenes: button.form.elements.scenes.checked }) }, { action: "cancel", label: game.i18n.localize("Cancel"), callback: () => null }],
    rejectClose: false
  });
  if (!cleanup) return false;

  const otherEntries = effectiveEntries.filter(entry => entry.importId !== targetImportId && !entry.cleanedAt);
  const referencedActors = new Set(otherEntries.flatMap(entry => entry.importedContent?.actorUuids ?? []));
  const referencedUsers = new Set(otherEntries.flatMap(entry => entry.importedContent?.userIds ?? []));
  const referencedScenes = new Set(otherEntries.flatMap(entry => entry.importedContent?.sceneUuids ?? []));
  const importedUsers = [...new Set(manifest.userIds ?? [])].map(id => game.users.get(id)).filter(u => u && u.id !== game.user.id && u.role === 1 && u.getFlag(MODULE_ID, "sessionImportedUser") && !referencedUsers.has(u.id));
  const deleteUsers = cleanup.users && importedUsers.length; /*
    window: { title: "Sessionbenutzer entfernen" },
    content: `<p>Auch die ${importedUsers.length} durch den Sessiontransfer angelegten Player-Benutzer löschen?</p><ul>${importedUsers.map(u => `<li>${foundry.utils.escapeHTML(u.name)}</li>`).join("")}</ul><p>Bestehende Benutzer und Spielleiterzugänge bleiben erhalten.</p>`,
    yes: { label: uiText("TOVF.Interface.DeleteUsers_181024", "Benutzer löschen") }, no: { label: "Benutzer behalten" }
  }); */

  if (cleanup.actors) for (const uuid of actorUuids) {
    if (referencedActors.has(uuid)) continue;
    const actor = await fromUuid(uuid).catch(() => null);
    if (actor?.getFlag(MODULE_ID, "sessionImportId") === targetImportId || !targetImportId) await deleteExistingDocument(actor);
  }
  const folderIds = cleanup.actors ? [...new Set(manifest.actorFolderIds ?? [])] : [];
  const folders = folderIds.map(id => game.folders.get(id)).filter(Boolean)
    .sort((left, right) => (right.ancestors?.length ?? 0) - (left.ancestors?.length ?? 0));
  for (const folder of folders) {
    const hasDocuments = game.actors.some(actor => actor.folder?.id === folder.id);
    const hasChildren = game.folders.some(candidate => folderParentId(candidate) === folder.id);
    if (!hasDocuments && !hasChildren) await deleteExistingDocument(folder);
  }
  if (deleteUsers) {
    for (const user of importedUsers) await deleteExistingDocument(user);
    const state = foundry.utils.deepClone(game.settings.get(MODULE_ID, "campaignLedger") ?? {});
    const removed = new Set(importedUsers.map(u => u.id));
    for (const [personId, userId] of Object.entries(state.personLinks ?? {})) if (removed.has(userId)) delete state.personLinks[personId];
    state.revision = Number(state.revision ?? 0) + 1;
    await game.settings.set(MODULE_ID, "campaignLedger", state);
  }
  if (cleanup.scenes) for (const uuid of manifest.sceneUuids ?? []) {
    if (referencedScenes.has(uuid)) continue;
    const scene = await fromUuid(uuid).catch(() => null);
    if (scene?.getFlag(MODULE_ID, "sessionImportId") === targetImportId) await deleteExistingDocument(scene);
  }
  const storedEntry = history.entries.find(entry => entry.importId === targetImportId);
  if (storedEntry) {
    storedEntry.importedContent = {
      ...storedEntry.importedContent,
      ...(cleanup.actors ? { actorUuids: [], actorFolderIds: [] } : {}),
      ...(cleanup.users ? { userIds: [] } : {}),
      ...(cleanup.scenes ? { sceneUuids: [] } : {})
    };
    if (![...(storedEntry.importedContent.actorUuids ?? []), ...(storedEntry.importedContent.userIds ?? []), ...(storedEntry.importedContent.sceneUuids ?? [])].length) storedEntry.cleanedAt = Date.now();
    await game.settings.set(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY, history);
  } else if (historyEntry) {
    history.entries.push({
      ...foundry.utils.deepClone(historyEntry),
      cleanedAt: Date.now(),
      importedContent: { ...historyEntry.importedContent, actorUuids: [], actorFolderIds: [], userIds: [] }
    });
    await game.settings.set(MODULE_ID, SETTINGS.SESSION_IMPORT_HISTORY, history);
  }
  const hasRemainingContent = (!cleanup.actors && actorUuids.length)
    || (!cleanup.users && (manifest.userIds ?? []).length)
    || (!cleanup.scenes && (manifest.sceneUuids ?? []).length);
  if ((!targetImportId || active.importId === targetImportId) && !hasRemainingContent) await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_SESSION, {});
  ui.notifications.info(game.i18n.localize("DOWNTIME_MANAGER.Session.Workflow.CleanupComplete"));
  return true;
}

function managedSessionActors() {
  return game.actors.filter(actor => {
    const transfer = actor.getFlag(MODULE_ID, TRANSFER_FLAG);
    return transfer?.id && transfer?.baselineHash;
  });
}

function tokenPresetActorReferences(actors) {
  const referencedIds = new Set();
  for (const actor of actors) {
    const presets = actor.getFlag(MODULE_ID, "tokenPresets");
    if (!Array.isArray(presets)) continue;
    for (const preset of presets) {
      const actorId = String(preset?.actorId ?? "");
      if (actorId) referencedIds.add(actorId);
    }
  }
  return [...referencedIds].map(actorId => {
    const actor = game.actors.get(actorId);
    const transferId = actor?.getFlag(MODULE_ID, TRANSFER_FLAG)?.id;
    return transferId ? { actorId, transferId } : null;
  }).filter(Boolean);
}

function remapSessionResultTokenPresetActors(data, existingActor, references, candidates) {
  const presets = foundry.utils.getProperty(data, `flags.${MODULE_ID}.tokenPresets`);
  if (!Array.isArray(presets)) return data;
  const currentPresets = existingActor?.getFlag(MODULE_ID, "tokenPresets");
  const existingPresets = new Map((Array.isArray(currentPresets) ? currentPresets : [])
    .map(preset => [String(preset?.id ?? ""), preset]));
  const remapped = presets.map(preset => {
    const actorId = String(preset?.actorId ?? "");
    if (!actorId) return preset;
    const target = candidates.get(references.get(actorId));
    if (target) return { ...preset, actorId: target.id };
    const existingActorId = String(existingPresets.get(String(preset?.id ?? ""))?.actorId ?? "");
    return existingActorId && game.actors.has(existingActorId)
      ? { ...preset, actorId: existingActorId }
      : preset;
  });
  foundry.utils.setProperty(data, `flags.${MODULE_ID}.tokenPresets`, remapped);
  return data;
}

export async function exportSessionResult({ deceasedTransferIds = null } = {}) {
  assertGm();
  if (role() !== WORLD_ROLES.SESSION) throw new Error(game.i18n.localize("TOVF.Session.Error.SessionOnly"));
  const active = game.settings.get(MODULE_ID, SETTINGS.ACTIVE_SESSION) ?? {};
  const activeUuids = new Set(active.actorUuids ?? []);
  const actors = active.id && activeUuids.size
    ? managedSessionActors().filter(actor => activeUuids.has(actor.uuid))
    : managedSessionActors();
  if (!actors.length) throw new Error(game.i18n.localize("TOVF.Session.Error.NoManagedActors"));
  const entries = actors.map(actor => {
    const transfer = actor.getFlag(MODULE_ID, TRANSFER_FLAG);
    return {
      transferId: transfer.id,
      baselineHash: transfer.baselineHash,
      data: normalizeLegacyActiveEffects(actor.toObject())
    };
  });
  const participantIds = new Set(entries.map(entry => entry.transferId));
  const deceased = [...new Set(deceasedTransferIds ?? active.deceasedTransferIds ?? [])]
    .filter(transferId => participantIds.has(transferId));
  const bundle = {
    format: RESULT_FORMAT,
    formatVersion: TRANSFER_FORMAT_VERSION,
    metadata: baseMetadata(),
    actors: entries,
    actorReferences: tokenPresetActorReferences(actors),
    users: createSessionUserBundle(actors),
    session: active.id ? {
      id: active.id,
      title: active.title ?? "",
      summary: active.summary ?? "",
      participantTransferIds: entries.map(entry => entry.transferId),
      deceasedTransferIds: deceased
    } : null
  };
  foundry.utils.saveDataToFile(
    JSON.stringify(bundle, null, 2),
    "application/json",
    `RESULT_tov-feuerschwinge-${filenamePart(active.title || game.world.title)}-${bundle.metadata.exportedAt.slice(0, 10)}.json`
  );
  ui.notifications.info(game.i18n.format("TOVF.Session.ResultExportComplete", { count: actors.length }));
  if (active.id) await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_SESSION, { ...active, deceasedTransferIds: deceased, status: "played" });
  return bundle;
}

export async function importSessionResult(file) {
  assertGm();
  if (role() !== WORLD_ROLES.PRIMARY) throw new Error(game.i18n.localize("TOVF.Session.Error.PrimaryOnly"));
  if (!file) throw new Error(game.i18n.localize("TOVF.Session.Error.FileMissing"));
  const bundle = JSON.parse(await foundry.utils.readTextFromFile(file));
  validatePackage(bundle, RESULT_FORMAT);
  const activeSession = game.settings.get(MODULE_ID, SETTINGS.ACTIVE_SESSION) ?? {};

  const candidates = new Map(game.actors.map(actor => [actorTransferId(actor), actor]));
  const actorReferences = new Map((bundle.actorReferences ?? []).map(reference => [
    String(reference?.actorId ?? ""),
    String(reference?.transferId ?? "")
  ]).filter(([actorId, transferId]) => actorId && transferId));
  const rows = [];
  for (const entry of bundle.actors) {
    const actor = candidates.get(entry.transferId);
    rows.push({
      transferId: entry.transferId,
      actor,
      entry,
      name: actor?.name ?? entry.data?.name ?? entry.transferId
    });
  }
  if (!rows.length) throw new Error(game.i18n.localize("TOVF.Session.Error.NoMatchingActors"));
  const acceptedRows = rows.map(row => ({
    ...row,
    importedData: remapSessionResultTokenPresetActors(
      normalizeLegacyActiveEffects(foundry.utils.deepClone(row.entry.data)),
      row.actor,
      actorReferences,
      candidates
    )
  }));
  const importedRows = [];
  const skippedChanges = [];
  for (const row of acceptedRows) {
    try {
      const skipped = row.actor
        ? await replaceActorFromSessionResult(row.actor, row.importedData)
        : [];
      row.actor ??= await createActorFromSessionResult(row.entry, knownUserMapping(bundle.users));
      importedRows.push(row);
      skippedChanges.push(...skipped.map(entry => ({ ...entry, actor: row.name })));
    } catch (error) {
      skippedChanges.push({ actor: row.name, documentName: "Actor", id: row.actor?.id, action: "update", error });
      console.warn(`${MODULE_ID} | Skipping failed session-result Actor`, { actor: row.actor?.uuid, error });
    }
  }
  if (!importedRows.length) throw new Error(game.i18n.localize("TOVF.Session.Error.NoImportableActors"));
  const count = importedRows.length;
  const sameActiveSession = bundle.session?.id && bundle.session.id === activeSession.id ? activeSession : {};
  await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_SESSION, {
    ...sameActiveSession,
    id: bundle.session?.id ?? sameActiveSession.id ?? foundry.utils.randomID(),
    title: bundle.session?.title ?? sameActiveSession.title ?? "",
    summary: bundle.session?.summary ?? sameActiveSession.summary ?? "",
    actorUuids: importedRows.map(row => row.actor.uuid),
    participantTransferIds: importedRows.map(row => row.transferId),
    deceasedTransferIds: foundry.utils.deepClone(bundle.session?.deceasedTransferIds ?? []),
    status: "returned",
    returnedAt: Date.now()
  });
  Hooks.callAll("tovFeuerschwinge.sessionResultImported", {
    actorIds: importedRows.map(row => row.actor.id),
    actorUuids: importedRows.map(row => row.actor.uuid),
    sessionId: bundle.session?.id ?? null
  });
  ui.notifications.info(game.i18n.format("TOVF.Session.ResultImportComplete", { count }));
  if (skippedChanges.length) {
    ui.notifications.warn(game.i18n.format("TOVF.Session.ResultImportSkipped", { count: skippedChanges.length }));
  }
  return { count, skipped: skippedChanges, actorUuids: importedRows.map(row => row.actor.uuid), session: bundle.session ?? null };
}

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

class SessionTransferConfig extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "tov-feuerschwinge-session-transfer",
    tag: "form",
    classes: ["standard-form", "tovf-session-transfer"],
    position: { width: 720, height: 780 },
    window: { title: "TOVF.Session.Title", resizable: true },
    actions: {
      selectActors: this.#selectActors,
      exportSession: this.#exportSession,
      importSession: this.#importSession,
      exportResult: this.#exportResult,
      importResult: this.#importResult,
      saveActorRoot: this.#saveActorRoot,
      exportCompendiums: this.#exportCompendiums,
      importCompendiums: this.#importCompendiums
    }
  };

  static PARTS = {
    form: {
      template: `modules/${MODULE_ID}/templates/session-transfer.hbs`,
      scrollable: [""]
    }
  };

  async _prepareContext(options) {
    const currentRole = role();
    const configuredRootId = configuredActorRootId();
    const selectedRootId = this._actorRootId ?? configuredRootId;
    const actorFolders = game.folders.filter(folder => folder.type === "Actor");
    const folderPath = actorFolderPath;
    const actors = game.actors
      .filter(actor => actor.type === "pc" && actorIsWithinRoot(actor, selectedRootId))
      .sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang))
      .map(actor => ({
        id: actor.id,
        name: actor.name,
        img: actor.img,
        folder: actor.folder ? folderPath(actor.folder) : game.i18n.localize("TOVF.Transfer.Root"),
        transferFolder: actor.folder
          ? folderPath(actor.folder)
          : game.i18n.localize("TOVF.Session.OnlyActor"),
        searchText: `${actor.name} ${actor.folder ? folderPath(actor.folder) : ""}`.toLocaleLowerCase(),
        connected: game.users.some(user => (
          user.active
          && !user.isGM
          && actor.testUserPermission(user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER)
        ))
      }));
    const actorIds = new Set(actors.map(actor => actor.id));
    const players = game.users.filter(user => !user.isGM).map(user => {
      const owned = game.actors.filter(actor => actorIds.has(actor.id) && (
        (user.character?.id ?? user.character) === actor.id
        || actor.testUserPermission(user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER)
      ));
      return {
        id: user.id,
        name: user.name,
        active: user.active,
        actorIds: owned.map(actor => actor.id).join(","),
        characters: owned.map(actor => actor.name).join(", "),
        searchText: `${user.name} ${owned.map(actor => actor.name).join(" ")}`.toLocaleLowerCase()
      };
    }).filter(player => player.actorIds);
    return {
      ...(await super._prepareContext(options)),
      isPrimary: currentRole === WORLD_ROLES.PRIMARY,
      isSession: currentRole === WORLD_ROLES.SESSION,
      connectedActors: actors.filter(actor => actor.connected),
      otherActors: actors.filter(actor => !actor.connected),
      selectionMode: this._selectionMode ?? "character",
      selectByCharacter: (this._selectionMode ?? "character") === "character",
      selectByPlayer: this._selectionMode === "player",
      connectedPlayers: players.filter(player => player.active),
      otherPlayers: players.filter(player => !player.active),
      managedCount: managedSessionActors().length,
      actorFolders: [
        { id: "", name: game.i18n.localize("TOVF.Transfer.Root") },
        ...actorFolders.map(folder => ({
          id: folder.id,
          name: folderPath(folder)
        })).sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang))
      ],
      selectedActorRootId: selectedRootId,
      compendiumFolders: game.packs._formatFolderSelectOptions(),
      compendiumDestinations: [
        { id: "", name: game.i18n.localize("TOVF.Transfer.Root") },
        ...game.packs._formatFolderSelectOptions()
      ]
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    this.element.querySelector('[name="actorRoot"]')?.addEventListener("change", event => {
      this._actorRootId = event.currentTarget.value;
      this.render();
    });
    this.element.querySelector('[name="selectionMode"]')?.addEventListener("change", event => {
      this._selectionMode = event.currentTarget.value;
      this.render();
    });
    this.element.querySelector("[data-session-transfer-search]")?.addEventListener("input", event => {
      const query = event.currentTarget.value.trim().toLocaleLowerCase();
      for (const row of this.element.querySelectorAll("[data-session-transfer-entry]")) {
        row.hidden = Boolean(query && !row.dataset.search.includes(query));
      }
    });
  }

  static #selectActors(_event, target) {
    const mode = target.dataset.mode;
    for (const input of this.element.querySelectorAll('[name="actors"], [name="players"]')) {
      if (input.closest("[data-session-transfer-entry]")?.hidden) continue;
      input.checked = mode === "all" || (mode === "connected" && input.dataset.connected === "true");
    }
  }

  static async #exportSession() {
    return this.constructor.#run(async () => {
      const ids = Array.from(this.element.querySelectorAll('[name="actors"]:checked'), input => input.value);
      for (const input of this.element.querySelectorAll('[name="players"]:checked')) {
        ids.push(...String(input.dataset.actorIds ?? "").split(",").filter(Boolean));
      }
      const includeCompendiums = this.element.querySelector('[name="includeCompendiums"]')?.checked;
      await exportSession(ids, {
        actorRootId: this.element.querySelector('[name="actorRoot"]')?.value || "",
        includeFolders: this.element.querySelector('[name="includeActorFolders"]')?.checked ?? true,
        compendiumFolderId: includeCompendiums
          ? this.element.querySelector('[name="compendiumFolder"]')?.value || null
          : null
      });
    });
  }

  static async #importSession() {
    return this.constructor.#run(() => importSession(this.element.querySelector('[name="sessionFile"]').files[0]));
  }

  static async #exportResult() {
    return this.constructor.#run(exportSessionResult);
  }

  static async #importResult() {
    return this.constructor.#run(() => importSessionResult(this.element.querySelector('[name="resultFile"]').files[0]));
  }

  static async #saveActorRoot() {
    return this.constructor.#run(async () => {
      const folderId = this.element.querySelector('[name="actorRoot"]')?.value || "";
      await game.settings.set(MODULE_ID, SETTINGS.PLAYER_ACTOR_FOLDERS, { folderId });
      this._actorRootId = folderId;
      ui.notifications.info(game.i18n.localize("TOVF.Session.ActorRootSaved"));
    });
  }

  static async #exportCompendiums() {
    return this.constructor.#run(() => exportCompendiumFolder(
      this.element.querySelector('[name="standaloneCompendiumFolder"]')?.value
    ));
  }

  static async #importCompendiums() {
    return this.constructor.#run(() => importCompendiumFolder(
      this.element.querySelector('[name="compendiumFile"]')?.files[0],
      this.element.querySelector('[name="compendiumDestination"]')?.value || null
    ));
  }

  static async #run(action) {
    try {
      await action();
    } catch (error) {
      console.error(`${MODULE_ID} | Session transfer failed`, error);
      ui.notifications.error(error.message);
    }
  }
}

class CompendiumTransferConfig extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "tov-feuerschwinge-compendium-transfer",
    tag: "form",
    classes: ["standard-form", "tovf-session-transfer", "tovf-compendium-transfer"],
    position: { width: 620, height: "auto" },
    window: { title: "TOVF.Transfer.Title", resizable: true },
    actions: {
      exportCompendiums: this.#exportCompendiums,
      importCompendiums: this.#importCompendiums
    }
  };

  static PARTS = {
    form: { template: `modules/${MODULE_ID}/templates/compendium-transfer.hbs` }
  };

  async _prepareContext(options) {
    return {
      ...(await super._prepareContext(options)),
      compendiumFolders: game.packs._formatFolderSelectOptions(),
      compendiumDestinations: [
        { id: "", name: game.i18n.localize("TOVF.Transfer.Root") },
        ...game.packs._formatFolderSelectOptions()
      ]
    };
  }

  static async #exportCompendiums() {
    await this.#run(() => exportCompendiumFolder(
      this.element.querySelector('[name="standaloneCompendiumFolder"]')?.value
    ));
  }

  static async #importCompendiums() {
    await this.#run(() => importCompendiumFolder(
      this.element.querySelector('[name="compendiumFile"]')?.files[0],
      this.element.querySelector('[name="compendiumDestination"]')?.value || null
    ));
  }

  async #run(action) {
    try {
      await action();
    } catch (error) {
      console.error(`${MODULE_ID} | Compendium transfer failed`, error);
      ui.notifications.error(error.message);
    }
  }
}

export function registerSessionTransfer() {
  // The transfer workflow itself lives in the Session Manager. Only the
  // permanent world role belongs in Foundry's module configuration.
  game.settings.register(MODULE_ID, ROLE_SETTING, {
    name: "TOVF.Session.Role.Name",
    hint: "TOVF.Session.Role.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: {
      [WORLD_ROLES.PRIMARY]: "TOVF.Session.Role.Primary",
      [WORLD_ROLES.SESSION]: "TOVF.Session.Role.Session"
    },
    default: WORLD_ROLES.SESSION,
    restricted: true,
    requiresReload: true
  });
  game.settings.registerMenu(MODULE_ID, "compendiumTransfer", {
    name: "TOVF.Transfer.Settings.Name",
    label: "TOVF.Transfer.Settings.Label",
    hint: "TOVF.Transfer.Settings.Hint",
    icon: "fa-solid fa-box-archive",
    type: CompendiumTransferConfig,
    restricted: true
  });
}

export function sessionTransferApi() {
  return {
    exportSession,
    importSession,
    exportSessionResult,
    cleanupSessionImport,
    importSessionResultFile: importSessionResult
  };
}
