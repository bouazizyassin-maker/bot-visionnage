// Bot Discord : suivi des séries, films et animes à deux.
// Tourne sur Cloudflare Workers. Secrets à définir : DISCORD_TOKEN et TMDB_KEY.

const TYPES = {
  serie: { nom: "Série", emoji: "📺", salon: "📺・séries", couleur: 0x3498db },
  film: { nom: "Film", emoji: "🎬", salon: "🎬・films", couleur: 0xf1c40f },
  anime: { nom: "Anime", emoji: "🌸", salon: "🌸・animes", couleur: 0xe91e63 },
};
const STATUTS = {
  a_voir: { nom: "À commencer", emoji: "🕒" },
  en_cours: { nom: "En cours", emoji: "▶️" },
  pause: { nom: "En pause", emoji: "⏸️" },
  termine: { nom: "Terminé", emoji: "✅" },
};
const CATEGORIE = "🍿 Nos visionnages";
const SALONS = {
  menu: "🍿・on-regarde-quoi",
  ...Object.fromEntries(Object.entries(TYPES).map(([cle, t]) => [cle, t.salon])),
  historique: "✅・déjà-vus",
};

// Voir les salons, écrire, intégrer des liens, lire l'historique, gérer les salons
const PERMISSIONS = "85008";
const DROITS_BOT = "84992";
const ECRIRE = "2048";
const PRIVE = 64; // message visible seulement par la personne qui a cliqué
const CARTE = 32768; // format « Components V2 » : bannières, colonnes, séparateurs

// ------------------------------------------------------------ Base de données

let tablesPretes = false;

async function preparerTables(env) {
  if (tablesPretes) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS reglages (cle TEXT PRIMARY KEY, valeur TEXT)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS salons (
      serveur TEXT, role TEXT, salon TEXT, message TEXT, PRIMARY KEY (serveur, role))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS fiches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, serveur TEXT, type TEXT, ref TEXT, film INTEGER,
      titre TEXT, annee TEXT, resume TEXT, affiche TEXT, fond TEXT, infos TEXT,
      saisons TEXT,
      saison TEXT DEFAULT '', episode TEXT DEFAULT '', statut TEXT DEFAULT 'a_voir',
      salon TEXT, message TEXT, historique TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS notes (
      fiche INTEGER, membre TEXT, note REAL, avis TEXT, PRIMARY KEY (fiche, membre))`),
  ]);
  tablesPretes = true;
}

const premier = (env, sql, ...v) => env.DB.prepare(sql).bind(...v).first();
const executer = (env, sql, ...v) => env.DB.prepare(sql).bind(...v).run();
const tous = async (env, sql, ...v) => (await env.DB.prepare(sql).bind(...v).all()).results;

const lireSalon = (env, serveur, role) =>
  premier(env, "SELECT * FROM salons WHERE serveur=? AND role=?", serveur, role);
const lireNotes = (env, id) =>
  tous(env, "SELECT * FROM notes WHERE fiche=? ORDER BY rowid", id);

// ------------------------------------------------------------ Appels à Discord et TMDB

class ErreurApi extends Error {
  constructor(source, statut, detail) {
    super(`${source} ${statut} ${detail}`);
    this.source = source;
    this.statut = statut;
  }
}

async function discord(env, methode, chemin, corps) {
  for (let essai = 0; ; essai++) {
    const rep = await fetch(`https://discord.com/api/v10${chemin}`, {
      method: methode,
      headers: {
        Authorization: `Bot ${env.DISCORD_TOKEN.trim()}`,
        "User-Agent": "DiscordBot (https://workers.cloudflare.com, 1.0)",
        ...(corps ? { "Content-Type": "application/json" } : {}),
      },
      body: corps ? JSON.stringify(corps) : undefined,
    });
    if (rep.status === 429 && essai < 3) {
      const attente = Number(rep.headers.get("Retry-After")) || 1;
      if (attente <= 5) {
        await new Promise((fin) => setTimeout(fin, attente * 1000));
        continue;
      }
    }
    if (!rep.ok) throw new ErreurApi("discord", rep.status, (await rep.text()).slice(0, 300));
    return rep.status === 204 ? null : rep.json();
  }
}

/** Comme discord(), mais renvoie null si le message ou le salon n'existe plus. */
async function discordSiExiste(...args) {
  try {
    return (await discord(...args)) ?? true;
  } catch (e) {
    if (e.statut === 404) return null;
    throw e;
  }
}

async function tmdb(env, chemin, parametres = {}) {
  const cle = env.TMDB_KEY.trim();
  const url = new URL(`https://api.themoviedb.org/3${chemin}`);
  url.search = new URLSearchParams({ language: "fr-FR", ...parametres });
  const headers = { Accept: "application/json" };
  // Accepte la clé courte comme le long « jeton d'accès en lecture »
  if (cle.startsWith("ey")) headers.Authorization = `Bearer ${cle}`;
  else url.searchParams.set("api_key", cle);
  const rep = await fetch(url, { headers });
  if (!rep.ok) throw new ErreurApi("tmdb", rep.status, "");
  return rep.json();
}

const image = (chemin, taille = "w342") =>
  (chemin ? `https://image.tmdb.org/t/p/${taille}${chemin}` : "");

function simplifier(r, film) {
  return {
    ref: `${film ? "movie" : "tv"}-${r.id}`,
    film,
    titre: (film ? r.title : r.name) || "Sans titre",
    original: (film ? r.original_title : r.original_name) || "",
    annee: ((film ? r.release_date : r.first_air_date) || "").slice(0, 4),
    resume: r.overview || "",
    affiche: image(r.poster_path),
    fond: image(r.backdrop_path, "w1280"),
    japonais: r.original_language === "ja",
    animation: (r.genre_ids || []).includes(16),
  };
}

async function chercher(env, type, texte) {
  const recherche = async (film) =>
    (await tmdb(env, `/search/${film ? "movie" : "tv"}`, { query: texte, include_adult: "false" }))
      .results.map((r) => simplifier(r, film));
  if (type !== "anime") return (await recherche(type === "film")).slice(0, 10);
  // Un anime peut être une série ou un film : on garde l'animation, le japonais d'abord
  const trouves = (await Promise.all([recherche(false), recherche(true)]))
    .flat().filter((r) => r.animation);
  return [...trouves.filter((r) => r.japonais), ...trouves.filter((r) => !r.japonais)].slice(0, 10);
}

async function details(env, ref) {
  const [genre, id] = ref.split("-");
  const film = genre === "movie";
  const r = await tmdb(env, `/${genre}/${id}`);
  const saisons = {};
  // La saison 0 contient les épisodes spéciaux, on l'ignore
  for (const s of r.seasons || []) {
    if (s.season_number > 0) saisons[s.season_number] = s.episode_count;
  }
  const nb = Object.keys(saisons).length;
  const infos = [
    ...(r.genres || []).slice(0, 3).map((g) => g.name),
    nb && `${nb} saison${nb > 1 ? "s" : ""}`,
    r.runtime && `${Math.floor(r.runtime / 60)}h${String(r.runtime % 60).padStart(2, "0")}`,
  ].filter(Boolean).join(" · ");
  return { ...simplifier(r, film), saisons, infos };
}

/** Images des titres du moment, pour décorer le menu. */
async function tendances(env) {
  try {
    const { results } = await tmdb(env, "/trending/all/week");
    return results.filter((r) => r.backdrop_path && r.media_type !== "person").slice(0, 3)
      .map((r) => ({
        media: { url: image(r.backdrop_path, "w780") },
        description: couper(r.title || r.name || "Tendance", 200),
      }));
  } catch (e) {
    console.error(e);
    return []; // le menu marche aussi sans images
  }
}

// ------------------------------------------------------------ Affichage

const couper = (texte, max) => (texte.length > max ? texte.slice(0, max - 1).trimEnd() + "…" : texte);
const echapper = (texte) => texte.replace(/([\\*_~`|>\[\]])/g, "\\$1");
const nombre = (n) => String(n).replace(".", ",");
const entier = (texte) => (/^\d{1,6}$/.test(texte || "") ? Number(texte) : null);
const bouton = (id, style, label, emoji) => ({
  type: 2, custom_id: id, style, ...(label && { label }), ...(emoji && { emoji: { name: emoji } }),
});
const ligne = (...components) => ({ type: 1, components });
const texte = (content) => ({ type: 10, content });
const trait = () => ({ type: 14, divider: true, spacing: 1 });
const galerie = (items) => ({ type: 12, items });
const cadre = (accent_color, components) => ({ type: 17, accent_color, components });
/** Un texte avec une image à droite, ou le texte seul s'il n'y a pas d'image. */
const avecAffiche = (contenu, url) => (url
  ? { type: 9, components: [texte(contenu)], accessory: { type: 11, media: { url } } }
  : texte(contenu));
const carte = (...components) => ({ flags: CARTE, components, allowed_mentions: { parse: [] } });
const jauge = (part, plein, vide, taille) => {
  const n = Math.max(0, Math.min(taille, Math.round(part * taille)));
  return plein.repeat(n) + vide.repeat(taille - n);
};

/** « 8 », « 8,5 » ou « 8/10 » devient un nombre entre 0 et 10, sinon null. */
export function lireNote(texte) {
  const m = texte.trim().replace(",", ".").match(/^(\d{1,2}(?:\.\d+)?)(?:\s*\/\s*10)?$/);
  if (!m || Number(m[1]) > 10) return null;
  return Math.round(Number(m[1]) * 10) / 10;
}

export function progression(fiche) {
  if (fiche.film) return fiche.episode ? `Arrêté à ${fiche.episode}` : "Pas encore commencé";
  const total = JSON.parse(fiche.saisons || "{}")[fiche.saison];
  const morceaux = [];
  if (fiche.saison) morceaux.push(`Saison ${fiche.saison}`);
  if (fiche.episode) {
    const n = entier(fiche.episode);
    morceaux.push(`Épisode ${fiche.episode}${total && n !== null && n <= total ? `/${total}` : ""}`);
  }
  return morceaux.join(" · ") || "Pas encore commencé";
}

/** Épisode suivant, en passant à la saison d'après quand on connaît le nombre d'épisodes. */
export function suivant(fiche) {
  const saisons = JSON.parse(fiche.saisons || "{}");
  if (!fiche.saison && !fiche.episode) return { saison: saisons[1] ? "1" : "", episode: "1" };
  const n = fiche.episode ? entier(fiche.episode) : 0;
  if (n === null) return null;
  const s = entier(fiche.saison);
  if (s !== null && saisons[s] === n && saisons[s + 1]) {
    return { saison: String(s + 1), episode: "1" };
  }
  return { saison: fiche.saison, episode: String(n + 1) };
}

/** Part de la série déjà vue, de 0 à 1, ou null si on ne peut pas la calculer. */
export function avancement(fiche) {
  if (fiche.statut === "termine") return 1;
  const saisons = Object.entries(JSON.parse(fiche.saisons || "{}"));
  const s = entier(fiche.saison);
  const total = saisons.reduce((somme, [, n]) => somme + n, 0);
  if (fiche.film || s === null || !total) return null;
  const avant = saisons.filter(([n]) => Number(n) < s).reduce((somme, [, n]) => somme + n, 0);
  return Math.min(1, (avant + (entier(fiche.episode) || 0)) / total);
}

/** La carte d'une fiche. Les boutons sont absents dans « déjà vus ». */
function carteFiche(fiche, notes, boutons = []) {
  const type = TYPES[fiche.type];
  const statut = STATUTS[fiche.statut];
  const nom = echapper(fiche.titre);
  const titre = fiche.ref
    ? `[${nom}](https://www.themoviedb.org/${fiche.ref.replace("-", "/")})` : nom;
  const entete = [
    `## ${type.emoji} ${titre}`,
    `-# ${[type.nom, fiche.annee, fiche.infos].filter(Boolean).join(" · ")}`,
  ];
  if (fiche.resume) entete.push(echapper(couper(fiche.resume.replace(/\s+/g, " "), 280)));

  const suivi = [`${statut.emoji} **${statut.nom}**`];
  if (fiche.saison || fiche.episode) suivi.push(`### 📍 ${echapper(progression(fiche))}`);
  const part = avancement(fiche);
  if (part !== null) suivi.push(`${jauge(part, "▰", "▱", 14)} **${Math.floor(part * 100)} %**`);

  let avis = "-# ⭐ Personne n'a encore noté";
  if (notes.length) {
    const moyenne = notes.reduce((somme, n) => somme + n.note, 0) / notes.length;
    avis = [
      `### ${jauge(moyenne / 10, "★", "☆", 5)} ${nombre(moyenne.toFixed(1))}/10`,
      ...notes.slice(0, 6).map((n) => `<@${n.membre}> **${nombre(n.note)}/10**` +
        (n.avis ? `\n> *${echapper(n.avis.replace(/\s+/g, " "))}*` : "")),
    ].join("\n");
  }
  return carte(cadre(fiche.statut === "termine" ? 0x2ecc71 : type.couleur, [
    ...(fiche.fond ? [galerie([{ media: { url: fiche.fond } }])] : []),
    avecAffiche(entete.join("\n"), fiche.affiche),
    trait(),
    texte(suivi.join("\n")),
    trait(),
    texte(avis),
    ...boutons,
    ...(fiche.ref ? [texte("-# Infos et images : TMDB")] : []),
  ]));
}

function messageFiche(fiche, notes) {
  const boutons = [
    bouton(`position:${fiche.id}`, 1, "Où on en est", "📍"),
    bouton(`noter:${fiche.id}`, 1, "Noter", "⭐"),
    bouton(`supprimer:${fiche.id}`, 2, null, "🗑️"),
  ];
  if (!fiche.film) boutons.unshift(bouton(`plus:${fiche.id}`, 3, "+1 épisode"));
  return carteFiche(fiche, notes, [
    ligne({
      type: 3, custom_id: `statut:${fiche.id}`,
      options: Object.entries(STATUTS).map(([value, s]) => ({
        label: s.nom, value, emoji: { name: s.emoji }, default: value === fiche.statut,
      })),
    }),
    ligne(...boutons),
  ]);
}

async function messageMenu(env) {
  const images = await tendances(env);
  return carte(cadre(0x9b59b6, [
    texte("# 🍿 On regarde quoi ?\nChoisis dans le menu, tape un bout du titre, " +
      "et la fiche se crée dans le bon salon."),
    ...(images.length ? [galerie(images), texte("-# 🔥 Les tendances de la semaine")] : []),
    trait(),
    ligne({
      type: 3, custom_id: "menu", placeholder: "Série, film ou anime ?",
      options: Object.entries(TYPES).map(([value, t]) => ({
        label: t.nom, value, emoji: { name: t.emoji },
      })),
    }),
    texte("-# Ce bot utilise l'API TMDB mais n'est ni approuvé ni certifié par TMDB."),
  ]));
}

const champ = (custom_id, label, options = {}) => ({
  type: 18, label, component: { type: 4, custom_id, style: 1, ...options },
});

// ------------------------------------------------------------ Réponses aux clics

const json = (corps, status = 200) => Response.json(corps, { status });
const dire = (contenu, ...suite) => {
  const data = carte(texte(contenu), ...suite);
  return json({ type: 4, data: { ...data, flags: CARTE | PRIVE } });
};
const reflechir = () => json({ type: 5, data: { flags: PRIVE } });
const remplacer = (data) => json({ type: 7, data });
const formulaire = (custom_id, title, ...components) =>
  json({ type: 9, data: { custom_id, title: couper(title, 45), components } });

/** Modifie la réponse déjà envoyée à la personne. */
const completer = (env, i, ...components) =>
  discord(env, "PATCH", `/webhooks/${i.application_id}/${i.token}/messages/@original`,
    carte(...components));

function expliquer(e) {
  console.error(e);
  if (e.source === "tmdb") {
    return e.statut === 401
      ? "La clé TMDB est refusée. Vérifie le secret TMDB_KEY sur Cloudflare."
      : "TMDB ne répond pas pour le moment. Réessaie dans une minute.";
  }
  if (e.source === "discord" && e.statut === 403) {
    return "Il me manque une permission. Réinvite-moi avec le lien de la page du bot.";
  }
  if (e.source === "discord" && e.statut === 404) {
    return "Je ne trouve plus le salon. Relance `/installer`.";
  }
  return "Oups, ça n'a pas marché. Réessaie dans un instant.";
}

/** Fait un travail long après avoir répondu à Discord (qui n'attend que 3 secondes). */
function ensuite(ctx, env, i, travail) {
  ctx.waitUntil(travail().catch(async (e) => {
    await completer(env, i, texte(expliquer(e))).catch((e2) => console.error(e2));
  }));
}

async function installer(env, i) {
  const serveur = i.guild_id;
  const presents = new Map(
    (await discord(env, "GET", `/guilds/${serveur}/channels`)).map((s) => [s.id, s]));
  const connus = Object.fromEntries(
    (await tous(env, "SELECT * FROM salons WHERE serveur=?", serveur)).map((l) => [l.role, l]));

  let parent = Object.values(connus).map((l) => presents.get(l.salon)?.parent_id).find(Boolean);
  if (!parent) {
    parent = (await discord(env, "POST", `/guilds/${serveur}/channels`,
      { name: CATEGORIE, type: 4 })).id;
  }
  for (const [role, name] of Object.entries(SALONS)) {
    if (presents.has(connus[role]?.salon)) continue;
    const salon = await discord(env, "POST", `/guilds/${serveur}/channels`, {
      name, type: 0, parent_id: parent,
      // Seul le bot écrit ici, pour que les fiches restent lisibles
      permission_overwrites: [
        { id: serveur, type: 0, deny: ECRIRE },
        { id: i.application_id, type: 1, allow: DROITS_BOT },
      ],
    });
    connus[role] = { salon: salon.id, message: null };
    await executer(env, "INSERT OR REPLACE INTO salons VALUES (?,?,?,NULL)", serveur, role, salon.id);
  }
  const { salon, message } = connus.menu;
  if (message) await discordSiExiste(env, "DELETE", `/channels/${salon}/messages/${message}`);
  const menu = await discord(env, "POST", `/channels/${salon}/messages`, await messageMenu(env));
  await executer(env, "UPDATE salons SET message=? WHERE serveur=? AND role='menu'", menu.id, serveur);
  await completer(env, i, texte(`C'est prêt, ça se passe dans <#${salon}>`));
}

const lienFiche = (f) => `https://discord.com/channels/${f.serveur}/${f.salon}/${f.message}`;

async function ajouterFiche(env, i, type, infos) {
  const serveur = i.guild_id;
  if (infos.ref) {
    const deja = await premier(env,
      "SELECT * FROM fiches WHERE serveur=? AND type=? AND ref=? AND message IS NOT NULL",
      serveur, type, infos.ref);
    if (deja) {
      await completer(env, i, texte(`Vous l'avez déjà : ${lienFiche(deja)}`));
      return;
    }
  }
  const salon = await lireSalon(env, serveur, type);
  if (!salon) {
    await completer(env, i, texte("Le salon n'existe pas encore. Lance `/installer`."));
    return;
  }
  const fiche = await premier(env,
    `INSERT INTO fiches (serveur, type, ref, film, titre, annee, resume, affiche, fond, infos,
       saisons, salon)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    serveur, type, infos.ref || "", infos.film ? 1 : 0, infos.titre, infos.annee || "",
    infos.resume || "", infos.affiche || "", infos.fond || "", infos.infos || "",
    JSON.stringify(infos.saisons || {}), salon.salon);
  try {
    const message = await discord(env, "POST", `/channels/${salon.salon}/messages`,
      messageFiche(fiche, []));
    fiche.message = message.id;
  } catch (e) {
    await executer(env, "DELETE FROM fiches WHERE id=?", fiche.id);
    throw e;
  }
  await executer(env, "UPDATE fiches SET message=? WHERE id=?", fiche.message, fiche.id);
  await completer(env, i, texte(`C'est ajouté : ${lienFiche(fiche)}`));
}

async function montrerResultats(env, i, type, recherche) {
  const trouves = await chercher(env, type, recherche);
  const options = trouves.map((r) => ({
    label: couper(r.titre, 90) + (r.annee ? ` (${r.annee})` : ""),
    value: r.ref,
    description: couper(
      type === "anime" ? (r.film ? "Film" : "Série") + (r.original ? ` · ${r.original}` : "")
        : r.original !== r.titre ? r.original : r.resume, 100) || undefined,
  }));
  options.push({ label: "Pas dans la liste, je l'écris moi-même", value: "manuel", emoji: { name: "✏️" } });
  await completer(env, i, cadre(TYPES[type].couleur, [
    texte(trouves.length
      ? `### 🔎 Résultats pour « ${echapper(recherche)} »`
      : `Je n'ai rien trouvé pour « ${echapper(recherche)} ». Vérifie l'orthographe ou écris-le toi-même :`),
    ...trouves.slice(0, 5).map((r) => avecAffiche(
      `**${echapper(r.titre)}**${r.annee ? ` (${r.annee})` : ""}` +
      (r.resume ? `\n-# ${echapper(couper(r.resume.replace(/\s+/g, " "), 130))}` : ""), r.affiche)),
    ligne({ type: 3, custom_id: `choix:${type}`, placeholder: "C'est lequel ?", options }),
  ]));
}

/** Garde le salon « déjà vus » à jour avec les fiches terminées. */
async function synchroniserHistorique(env, id) {
  const fiche = await premier(env, "SELECT * FROM fiches WHERE id=?", id);
  if (!fiche) return;
  const salon = await lireSalon(env, fiche.serveur, "historique");
  if (!salon) return;
  const chemin = `/channels/${salon.salon}/messages`;
  if (fiche.statut !== "termine") {
    if (!fiche.historique) return;
    await discordSiExiste(env, "DELETE", `${chemin}/${fiche.historique}`);
    await executer(env, "UPDATE fiches SET historique=NULL WHERE id=?", id);
    return;
  }
  const corps = carteFiche(fiche, await lireNotes(env, id));
  if (fiche.historique
    && await discordSiExiste(env, "PATCH", `${chemin}/${fiche.historique}`, corps)) return;
  const copie = await discord(env, "POST", chemin, corps);
  await executer(env, "UPDATE fiches SET historique=? WHERE id=?", copie.id, id);
}

async function supprimerFiche(env, fiche) {
  if (fiche.historique) {
    const salon = await lireSalon(env, fiche.serveur, "historique");
    if (salon) {
      await discordSiExiste(env, "DELETE", `/channels/${salon.salon}/messages/${fiche.historique}`);
    }
  }
  await discordSiExiste(env, "DELETE", `/channels/${fiche.salon}/messages/${fiche.message}`);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM notes WHERE fiche=?").bind(fiche.id),
    env.DB.prepare("DELETE FROM fiches WHERE id=?").bind(fiche.id),
  ]);
}

async function rafraichir(env, ctx, id) {
  const fiche = await premier(env, "SELECT * FROM fiches WHERE id=?", id);
  ctx.waitUntil(synchroniserHistorique(env, id).catch((e) => console.error(e)));
  return remplacer(messageFiche(fiche, await lireNotes(env, id)));
}

/** Récupère les valeurs tapées dans un formulaire. */
function lireChamps(data) {
  const valeurs = {};
  for (const c of data.components || []) {
    const champLu = c.component || c.components?.[0];
    if (champLu) valeurs[champLu.custom_id] = (champLu.value || "").trim();
  }
  return valeurs;
}

async function repondre(i, env, ctx) {
  if (i.type === 1) return json({ type: 1 });
  if (!i.guild_id) return dire("Je marche seulement sur un serveur.");

  if (i.type === 2) {
    ensuite(ctx, env, i, () => installer(env, i));
    return reflechir();
  }

  const [action, cible] = i.data.custom_id.split(":");
  const choix = i.data.values?.[0];
  const champs = i.type === 5 ? lireChamps(i.data) : {};

  // --- Ajouter une fiche
  if (action === "menu") {
    // Remet le menu à zéro pour pouvoir rechoisir le même type
    ctx.waitUntil(messageMenu(env)
      .then((m) => discord(env, "PATCH", `/channels/${i.channel_id}/messages/${i.message.id}`, m))
      .catch((e) => console.error(e)));
    return formulaire(`chercher:${choix}`, `Ajouter : ${TYPES[choix].nom}`,
      champ("titre", "Quel titre ?", { max_length: 80, placeholder: "Un bout du titre suffit" }));
  }
  if (action === "chercher") {
    if (!champs.titre) return dire("Il me faut un titre.");
    ensuite(ctx, env, i, () => montrerResultats(env, i, cible, champs.titre));
    return reflechir();
  }
  if (action === "choix" && choix === "manuel") {
    return formulaire(`manuel:${cible}`, `Ajouter : ${TYPES[cible].nom}`,
      champ("titre", "Titre", { max_length: 100 }));
  }
  if (action === "choix") {
    ensuite(ctx, env, i, async () => ajouterFiche(env, i, cible, await details(env, choix)));
    return remplacer(carte(texte("J'ajoute la fiche…")));
  }
  if (action === "manuel") {
    if (!champs.titre) return dire("Il me faut un titre.");
    ensuite(ctx, env, i, () =>
      ajouterFiche(env, i, cible, { titre: champs.titre, film: cible === "film" }));
    return remplacer(carte(texte("J'ajoute la fiche…")));
  }

  // --- Boutons d'une fiche
  const fiche = await premier(env, "SELECT * FROM fiches WHERE id=? AND serveur=?",
    Number(cible), i.guild_id);
  if (!fiche) return dire("Je ne retrouve plus cette fiche. Recrée-la depuis le menu.");

  switch (action) {
    case "statut":
      await executer(env, "UPDATE fiches SET statut=? WHERE id=?", choix, fiche.id);
      return rafraichir(env, ctx, fiche.id);

    case "plus": {
      const p = suivant(fiche);
      if (!p) {
        return dire(`Je ne sais pas ajouter 1 à « ${echapper(fiche.episode)} ». Utilise plutôt 📍.`);
      }
      await executer(env,
        `UPDATE fiches SET saison=?, episode=?,
         statut=CASE statut WHEN 'termine' THEN statut ELSE 'en_cours' END WHERE id=?`,
        p.saison, p.episode, fiche.id);
      return rafraichir(env, ctx, fiche.id);
    }

    case "position":
      if (i.type === 3) {
        const options = { required: false, max_length: 15 };
        return fiche.film
          ? formulaire(`position:${fiche.id}`, "Où on s'est arrêtés",
            champ("episode", "À quelle minute ?", { ...options, value: fiche.episode, placeholder: "Ex : 0h45" }))
          : formulaire(`position:${fiche.id}`, "Où on s'est arrêtés",
            champ("saison", "Saison", { ...options, value: fiche.saison, placeholder: "Ex : 1" }),
            champ("episode", "Épisode", { ...options, value: fiche.episode, placeholder: "Ex : 5" }));
      }
      await executer(env,
        `UPDATE fiches SET saison=?, episode=?,
         statut=CASE statut WHEN 'a_voir' THEN 'en_cours' ELSE statut END WHERE id=?`,
        champs.saison || "", champs.episode || "", fiche.id);
      return rafraichir(env, ctx, fiche.id);

    case "noter": {
      const membre = i.member.user.id;
      if (i.type === 3) {
        const avant = await premier(env,
          "SELECT * FROM notes WHERE fiche=? AND membre=?", fiche.id, membre);
        return formulaire(`noter:${fiche.id}`, "Ta note",
          champ("note", "Note sur 10", {
            max_length: 7, placeholder: "Ex : 8,5", value: avant ? nombre(avant.note) : "",
          }),
          champ("avis", "Ton avis (facultatif)", {
            style: 2, required: false, max_length: 180, value: avant?.avis || "",
          }));
      }
      const note = lireNote(champs.note || "");
      if (note === null) return dire("La note doit être un nombre entre 0 et 10.");
      await executer(env,
        `INSERT INTO notes VALUES (?,?,?,?) ON CONFLICT(fiche, membre)
         DO UPDATE SET note=excluded.note, avis=excluded.avis`,
        fiche.id, membre, note, champs.avis || "");
      return rafraichir(env, ctx, fiche.id);
    }

    case "supprimer":
      return dire(`Supprimer **${echapper(fiche.titre)}** et ses notes ?`,
        ligne(bouton(`confirmer:${fiche.id}`, 4, "Oui, supprimer")));

    case "confirmer":
      ensuite(ctx, env, i, () => supprimerFiche(env, fiche));
      return remplacer(carte(texte("Fiche supprimée.")));
  }
  return dire("Je ne connais pas ce bouton.");
}

// ------------------------------------------------------------ Sécurité

const octets = (hex) => new Uint8Array((hex.match(/../g) || []).map((o) => parseInt(o, 16)));
let clePublique;

/** Vérifie que la requête vient bien de Discord. */
async function vientDeDiscord(requete, corps, env) {
  const signature = requete.headers.get("X-Signature-Ed25519");
  const date = requete.headers.get("X-Signature-Timestamp");
  if (!signature || !date) return false;
  if (!clePublique) {
    const ligneCle = await premier(env, "SELECT valeur FROM reglages WHERE cle='cle_publique'");
    if (!ligneCle) return false;
    clePublique = await crypto.subtle.importKey(
      "raw", octets(ligneCle.valeur), { name: "Ed25519" }, false, ["verify"]);
  }
  try {
    return await crypto.subtle.verify({ name: "Ed25519" }, clePublique, octets(signature),
      new TextEncoder().encode(date + corps));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ Page d'installation

function page(contenu, status = 200) {
  return new Response(`<!doctype html><html lang="fr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Bot visionnage</title>
<style>:root{color-scheme:light dark}body{font:18px/1.6 system-ui;max-width:34rem;margin:12vh auto;padding:0 1.2rem}
button,.lien{display:inline-block;font:inherit;font-weight:600;background:#5865f2;color:#fff;border:0;border-radius:8px;padding:.6rem 1.2rem;cursor:pointer;text-decoration:none}</style>
<h1>🍿 Bot visionnage</h1>${contenu}</html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function activer(requete, env) {
  let appli;
  try {
    appli = await discord(env, "GET", "/applications/@me");
  } catch (e) {
    console.error(e);
    return page(e.statut === 401
      ? "<p>Discord refuse le token. Refais <b>Reset Token</b> et remplace le secret <code>DISCORD_TOKEN</code>.</p>"
      : "<p>Discord ne répond pas pour le moment. Réessaie dans une minute.</p>", 502);
  }
  try {
    await tmdb(env, "/configuration");
  } catch (e) {
    console.error(e);
    return page(e.statut === 401
      ? "<p>TMDB refuse la clé. Vérifie le secret <code>TMDB_KEY</code>.</p>"
      : "<p>TMDB ne répond pas pour le moment. Réessaie dans une minute.</p>", 502);
  }
  await executer(env, "INSERT OR REPLACE INTO reglages VALUES ('cle_publique', ?)", appli.verify_key);
  clePublique = undefined;
  try {
    await discord(env, "PUT", `/applications/${appli.id}/commands`, [{
      name: "installer", description: "Crée les salons et le menu déroulant",
      default_member_permissions: "32", contexts: [0],
    }]);
    await discord(env, "PATCH", "/applications/@me", {
      interactions_endpoint_url: `${new URL(requete.url).origin}/interactions`,
    });
  } catch (e) {
    console.error(e);
    return page("<p>Discord n'a pas accepté l'adresse du bot. Attends une minute puis réessaie.</p>", 502);
  }
  const lien = `https://discord.com/oauth2/authorize?client_id=${appli.id}` +
    `&permissions=${PERMISSIONS}&scope=bot+applications.commands`;
  return page(`<p>✅ Le bot est activé.</p><p><a class="lien" href="${lien}">Ajouter à mon serveur</a></p>
<p>Ensuite, tape <code>/installer</code> sur ton serveur Discord.</p>`);
}

export default {
  async fetch(requete, env, ctx) {
    const { pathname } = new URL(requete.url);

    if (pathname === "/interactions" && requete.method === "POST") {
      await preparerTables(env);
      const corps = await requete.text();
      if (!(await vientDeDiscord(requete, corps, env))) {
        return new Response("Signature invalide", { status: 401 });
      }
      try {
        return await repondre(JSON.parse(corps), env, ctx);
      } catch (e) {
        return dire(expliquer(e));
      }
    }

    if (pathname !== "/") return new Response("Introuvable", { status: 404 });
    if (!env.DB) return page("<p>La base de données manque. Relance le déploiement sur Cloudflare.</p>", 500);
    const manquants = ["DISCORD_TOKEN", "TMDB_KEY"].filter((nom) => !env[nom]);
    if (manquants.length) {
      return page(`<p>Il manque encore ces secrets sur Cloudflare : <b>${manquants.join(" et ")}</b>.</p>
<p>Ajoute-les, puis recharge cette page.</p>`);
    }
    if (requete.method === "POST") {
      await preparerTables(env);
      return activer(requete, env);
    }
    return page('<p>Tout est prêt.</p><form method="post"><button>Activer le bot</button></form>');
  },
};
