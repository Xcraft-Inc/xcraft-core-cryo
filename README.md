# 📘 xcraft-core-cryo

## Aperçu

`xcraft-core-cryo` est la couche de persistance de l'écosystème Xcraft, basée sur SQLite. Il implémente un magasin d'actions (_event sourcing_) : les actions des acteurs Goblin et Elf sont gelées (`freeze`) dans une base, puis dégelées (`thaw`) pour reconstruire leur état.

Il fournit aussi la recherche plein texte (FTS5), la recherche vectorielle (`sqlite-vector`), la synchronisation par `commitId`, le bootstrap depuis un flux distant, le nettoyage de l'historique et une publication optionnelle vers Google Cloud Pub/Sub.

## Sommaire

- [Structure du module](#structure-du-module)
- [Fonctionnement global](#fonctionnement-global)
- [Exemples d'utilisation](#exemples-dutilisation)
- [Interactions avec d'autres modules](#interactions-avec-dautres-modules)
- [Configuration avancée](#configuration-avancée)
- [Détails des sources](#détails-des-sources)
- [Licence](#licence)

## Structure du module

- **`cryo.js`** : expose les commandes `cryo.*` sur le bus et charge les endpoints.
- **`cryoCheckpoints.js`** : expose l'acteur Elf singleton `CryoCheckpoints`.
- **`lib/cryo.js`** : classe `Cryo`, qui hérite de `SQLite` ([xcraft-core-book]).
- **`lib/index.js`** : instance unique de `Cryo`.
- **`lib/cryoCheckpoint.js`** : fabrique un acteur `CryoCheckpoint` par base.
- **`lib/cryoCheckpoints.js`** : logique de l'acteur `CryoCheckpoints`.
- **`lib/soulSweeper.js`** : nettoyage des actions.
- **`lib/streamSQL.js`** et **`lib/streamPort.js`** : streams SQLite et inter-threads.
- **`lib/sqlite-vector/loader.js`** : extension vectorielle.
- **`lib/endpoints/googleQueue.js`** : endpoint Google Pub/Sub.
- **`lib/workers/`** : workers Piscina d'écriture (`insert.js`) et de lecture (`retrieve.js`).

## Fonctionnement global

Le cœur de Cryo est un service, et non un acteur : les méthodes publiques de la classe `Cryo` deviennent des commandes `cryo.<méthode>`. Seuls les points de contrôle (_checkpoints_) sont des acteurs.

```
Acteur ──► bus Xcraft ──► cryo.js ──► Cryo ──► SQLite (var/cryo/<db>.db)
                             │
                             └──► endpoints (googleQueue)
```

### Table `actions`

- `rowid` : clé primaire auto-incrémentée.
- `timestamp` : horodatage de l'action.
- `goblin` : identifiant de l'acteur (ex. `myEntity-myEntity@1`).
- `action` : contenu JSON.
- `version` : version de l'application.
- `type` : type d'action (`create`, `persist`, etc.).
- `commitId` : identifiant de synchronisation (`NULL` si non synchronisé).

Des index couvrent `(goblin, type)`, `goblin` (actions non commitées), `(goblin, timestamp DESC)`, `timestamp`, `type`, `commitId` et `rowid`.

### Cycle d'une commande

1. `cryo.js` appelle la méthode de l'instance `Cryo`.
2. Le résultat est transmis aux endpoints actifs qui possèdent une méthode du même nom.
3. L'événement `cryo.<commande>.<msgId>.finished` est envoyé avec le résultat.
4. En cas d'exception, `cryo.<commande>.<msgId>.error` contient `code`, `message` et `stack`.

Pour `freeze`, l'événement `finished` contient `{action, lastInsertRowid}` si l'action est un `persist`, et `undefined` sinon.

### Ouverture d'une base

À la première utilisation, Cryo :

- applique les PRAGMA (`case_sensitive_like`, `journal_mode`, et `synchronous = NORMAL` en WAL) ;
- crée les tables, index et triggers selon la configuration ;
- migre le schéma (`user_version` courant : 12) ;
- supprime les goblins listés dans `migrations.cleanings` ;
- lance `ANALYZE` via `PRAGMA optimize` si le nombre d'index a changé ;
- crée un `SoulSweeper` pour la base.

### Recherche plein texte (FTS5)

Avec `enableFTS`, la table `lastPersistedActions` conserve le dernier `persist` de chaque goblin. Une entité au statut `trashed` en est retirée. La table virtuelle `fts_idx` indexe `state.meta.index`.

Des triggers SQL publient des notifications sur les topics enregistrés par type d'acteur (insertion, mise à jour, suppression). La donnée de l'événement est l'identifiant du goblin. Pendant une transaction, les notifications sont retenues jusqu'au `commit`. Elles sont désactivées pendant un bootstrap.

### Recherche vectorielle

`enableVEC` exige `enableFTS`. La table `embeddings` contient `locale`, `scope`, `documentId`, `chunkId` et `embedding` (BLOB). Le texte des morceaux n'y est pas stocké.

L'état persisté fournit les vecteurs dans `meta.vectors`, sous la forme `{chunkId: "<vecteur en hexadécimal>"}`. La table `embeddingsIndex` associe chaque document au `rowid` du `persist` indexé, pour repérer les embeddings obsolètes.

```
persist d'un goblin « indexedContent »
  → trigger sur lastPersistedActions
  → topic <worker-vec-embed>
  → worker Piscina « embed »
  → remplacement dans embeddings et embeddingsIndex
```

La sortie d'un document de `lastPersistedActions` supprime ses vecteurs par trigger.

### Transactions et verrous

`begin`, `immediate` et `exclusive` acquièrent un mutex par base. `commit` et `rollback` le libèrent. Toute transaction ouverte doit donc être terminée par l'une de ces deux commandes.

### Synchronisation

```
Client                                   Serveur
  │ getDataForSync → stagedActions, commitIds
  │ prepareDataForSync (commitId zéro)      │
  │ ─────────── envoi des actions ────────► │
  │ ◄────────── serverCommitId ──────────── │
  │ updateActionsAfterSync                  │
```

Le commitId zéro (`00000000-0000-0000-0000-000000000000`) marque les actions en transit.

### Checkpoints

Chaque base peut recevoir un acteur `<db>CryoCheckpoint` dont le `persist` sert de repère de synchronisation. Son dernier `persist` commité est inclus dans les `commitIds` envoyés par `getDataForSync`. Le nettoyage traite ces acteurs à part.

### Bootstrap

`bootstrapActions` remplit une base temporaire `.<db>` depuis un flux distant, construit les tables FTS/VEC et les index, puis remplace la base principale. La progression est publiée sur `cryo.bootstrapActions.progress` (`{pos, max}`).

Avec `rename`, l'ancienne base est renommée en `.db.old` et ses actions locales en attente sont réinjectées. La base doit alors déjà être ouverte.

### Gestion des erreurs

- `freeze` n'est pas fatal : une erreur est journalisée et la méthode retourne `null`.
- La plupart des méthodes ne font rien si SQLite n'est pas utilisable.
- `bootstrapActions` supprime la base temporaire et relance l'exception en cas d'échec détecté.
- `sweep` et `sweepByMaxCount` journalisent l'erreur d'une base et passent à la suivante.
- Les streams propagent les erreurs à travers le `MessagePort`.

### Limites connues

- Les workers `populate`, `embed`, `refreshEmbeddings` et `bootstrap` journalisent leurs erreurs sans les propager. Un bootstrap incomplet peut donc remplacer la base principale.
- `dump` crée une table à l'ancien schéma puis y copie `SELECT *`. Avec le schéma actuel, les colonnes sont décalées (`rowid` arrive dans `timestamp`, etc.).
- `commit` ne libère pas le mutex si l'instruction `COMMIT` elle-même échoue.
- `bootstrapActions` ne libère pas le mutex si l'ouverture de la base temporaire échoue.
- `migrations.cleanings` vise aussi `lastPersistedActions` : sur une base sans FTS qui n'a pas cette table, la préparation de la requête échoue.
- `actionsSync` doit exister dans la configuration de [xcraft-core-goblin], car `checkpointMod` est lu sans protection.
- Avec `googleQueue` actif, un `freeze` qui retourne `null` provoque une erreur dans l'endpoint.

### Performances

- Les écritures et lectures massives passent par des threads séparés.
- Un index explicite sur `rowid` sert d'index couvrant pour les comptages par plage.
- Les lots de `ReadableSQL` s'adaptent à la taille des données.
- `VACUUM` est lancé par un nettoyage qui supprime au moins 100 000 lignes. Cette opération peut être longue.
- Les méthodes du `SoulSweeper` sont synchrones et potentiellement lentes.

## Exemples d'utilisation

Les exemples s'exécutent dans une quête.

### Persister dans une transaction

```javascript
const cryo = this.quest.getAPI('cryo');
const db = 'myDatabase';

await cryo.immediate({db});
try {
  await cryo.freeze({
    db,
    action: {
      type: 'persist',
      payload: {
        state: {
          id: 'myEntity@1',
          meta: {
            status: 'published',
            index: 'contenu recherchable',
            locale: 'fr',
          },
        },
      },
    },
    rules: {goblin: 'myEntity-myEntity@1', mode: 'last'},
  });
  await cryo.commit({db});
} catch (ex) {
  await cryo.rollback({db});
  throw ex;
}
```

### Relire les actions d'un type

```javascript
const cryo = this.quest.getAPI('cryo');

// Les lignes arrivent par les événements 'cryo.thawed.myDatabase'
const count = await cryo.thaw({
  db: 'myDatabase',
  timestamp: new Date().toISOString(),
  type: 'myEntity',
  length: 100,
  offset: 0,
});
```

### Réagir aux modifications

```javascript
const cryo = this.quest.getAPI('cryo');

await cryo.registerLastActionTriggers({
  actorType: 'myEntity',
  onInsertTopic: '<my-entity-changed>',
  onUpdateTopic: '<my-entity-changed>',
});
```

### Nettoyer une base

```javascript
const cryo = this.quest.getAPI('cryo');

const changes = await cryo.sweep({
  dbs: ['myDatabase'],
  max: 5,
  days: 15,
  checkpoints: 50,
});
console.log(changes); // {myDatabase: 1234}
```

### Mettre à jour les checkpoints

```javascript
// Réservé aux utilisateurs de rang « admin »
const checkpoints = new CryoCheckpoints(this);
await checkpoints.checkpoints$tool();
```

### Écrire un middleware

```javascript
// Chargé avec cryo.loadMiddleware({middlewarePath})
module.exports = (rows) =>
  rows.filter((row) => !row.goblin.startsWith('obsolete-'));
```

## Interactions avec d'autres modules

- **[xcraft-core-book]** : classe `SQLite` héritée par `Cryo`.
- **[xcraft-core-goblin]** : acteurs Elf, liste des bases Ripley et configuration `actionsSync`.
- **[xcraft-core-stones]** : types de la shape des checkpoints.
- **[xcraft-core-bus]** : chargement dynamique des modules de checkpoint.
- **[xcraft-core-server]** : découverte et chargement des commandes.
- **[xcraft-core-etc]** : configuration.
- **[xcraft-core-host]** : version applicative, `resourcesPath` et clé de routage.
- **[xcraft-core-transport]** : réception des flux avec `Streamer`.
- **[xcraft-core-utils]** : mutex et manipulation de chaînes.
- **[xcraft-core-fs]** : opérations sur les fichiers.
- **[xcraft-core-log]** : journal du `SoulSweeper`.

Les bibliothèques tierces principales sont `piscina`, `gigawatts`, `safe-stable-stringify`, `@sqliteai/sqlite-vector` et, en option, `@google-cloud/pubsub`.

## Configuration avancée

| Option                       | Description                     | Type    | Valeur par défaut |
| ---------------------------- | ------------------------------- | ------- | ----------------- |
| `journal`                    | Mode journal SQLite             | String  | `"WAL"`           |
| `endpoints`                  | Endpoints à activer             | Array   | `[]`              |
| `enableFTS`                  | Recherche plein texte           | Boolean | `false`           |
| `enableVEC`                  | Recherche vectorielle           | Boolean | `false`           |
| `fts.list`                   | Bases avec FTS (toutes si vide) | Array   | `[]`              |
| `vec.list`                   | Bases avec VEC (toutes si vide) | Array   | `[]`              |
| `vec.dimensions`             | Dimensions des embeddings       | Number  | `4096`            |
| `vec.vecFunc`                | `vec_f32` ou `vec_int8`         | String  | `"vec_f32"`       |
| `vec.defaultLocale`          | Locale par défaut des vecteurs  | String  | `"fr"`            |
| `migrations.cleanings`       | Types à supprimer, par base     | Object  | `null`            |
| `enableTimetable`            | Table `timetable`               | Boolean | `false`           |
| `workers.streamPort.timeout` | Silence maximal du lecteur (ms) | Number  | `120000`          |
| `googleQueue.topic`          | Topic Pub/Sub                   | String  | `""`              |
| `googleQueue.authFile`       | Fichier d'authentification      | String  | `""`              |
| `googleQueue.orderingPrefix` | Clé d'ordonnancement            | String  | `""`              |

La table `timetable` contient 64 000 jours à partir du 2000-01-01.

### Variables d'environnement

| Variable                         | Description                          | Exemple                   | Valeur par défaut |
| -------------------------------- | ------------------------------------ | ------------------------- | ----------------- |
| `GOOGLE_APPLICATION_CREDENTIALS` | Définie par l'endpoint `googleQueue` | `/app/resources/gcp.json` | —                 |

## Détails des sources

### `cryo.js`

Instancie les endpoints de `lib/endpoints` listés dans la configuration. Il génère un handler pour chaque méthode de `Cryo.prototype` dont le nom ne commence pas par `_`. Les commandes déclarées sont toutes parallèles.

Les entrées `close` et `timestamp` sont déclarées, mais ces méthodes héritées de `SQLite` ne reçoivent pas de handler par ce mécanisme. La fonction `dispose` exportée ferme l'instance.

### `cryoCheckpoints.js` et `lib/cryoCheckpoints.js`

`CryoCheckpoints` est un acteur singleton (`Elf.Alone`) sans état persistant, sans quête `boot` ni `init`. Il ne publie et ne souscrit aucun événement explicitement.

Pour chaque base Ripley, il crée un feed, instancie le checkpoint `<nom>CryoCheckpoint@main`, puis appelle `upsert`. Une base dont l'acteur n'est pas chargé est ignorée avec un avertissement.

#### Méthodes publiques

- **`checkpoints$tool()`** — Met à jour tous les checkpoints et retourne `'done'`. Lève `Forbidden` si l'utilisateur n'est pas `admin`.
- **`$tool(tool)`** — Point d'entrée d'outil ; retourne un objet vide.

### `lib/cryoCheckpoint.js`

Génère dynamiquement la classe `<db>CryoCheckpoint` (Elf) et sa logique (`Elf.Archetype`), persistée dans la base `<db>`.

#### État et modèle de données

La shape `CryoCheckpointShape` comporte :

- `id` (string) : identifiant de l'acteur ;
- `generation` (number) : compteur de mises à jour.

#### Cycle de vie

1. `load` charge le module sur le bus pour une base donnée.
2. `create` initialise `id` et persiste.
3. Chaque `upsert` incrémente `generation` et persiste.
4. `delete` ne fait aucun traitement particulier.

Aucun événement n'est publié ou souscrit explicitement.

#### Méthodes publiques

- **`create(id, desktopId)`** — Crée l'acteur et retourne l'instance.
- **`upsert()`** — Initialise `generation` à 0 si nécessaire, l'incrémente et persiste.
- **`delete()`** — Destructeur vide.

#### Fonctions exportées

- **`toCheckpointName(db, isClass=false)`** — Nom nettoyé de la base, suivi de `CryoCheckpoint`.
- **`load(resp, db)`** — Charge l'acteur de la base sur le bus.
- **`xcraftCommands(db)`** — Construit les commandes de l'acteur.

### `lib/cryo.js`

Le constructeur `Cryo(cryoConfig, appVersion=null, location=null)` utilise par défaut `<xcraftRoot>/var/cryo` et la version fournie par [xcraft-core-host], ou `unknown`.

Deux types de pools existent : un par base avec un seul thread pour l'écriture, et un pool partagé pour la lecture.

Les méthodes de commande ont la signature `(resp, msg)` ; les paramètres ci-dessous sont les champs de `msg.data`.

#### Méthodes publiques : persistance et lecture

- **`freeze(db, action, rules, raw=false)`** — Ajoute une action. `rules` vaut `{goblin, mode}`, avec `mode` égal à `all` ou `last`. En mode `last` avec `commitId`, l'historique antérieur du goblin est supprimé. Un `persist` sans `commitId` identique au précédent annule les actions en attente sans rien ajouter. Une action `raw` de type `persist` est ignorée si la dernière action n'est pas un `persist`.
- **`thaw(db, timestamp, type, length, offset)`** — Émet sur `cryo.thawed.<db>` la dernière action de chaque goblin, après middlewares. La pagination exige `type` et `length`. Retourne le nombre de lignes lues.
- **`frozen(db, timestamp, type)`** — Retourne `{count, timestamp}`.
- **`actions(db, from, to)`** — Émet `{timestamp, goblin}` sur `cryo.actions.<db>`.
- **`getEntityTypeCount(db)`** — Retourne `[{type, count}]`.
- **`isEmpty(db)`** — Retourne `{exists, empty}`.
- **`hasGoblin(db, goblin)`** — Retourne `{exist: 1}` ou `undefined`.
- **`isAlreadyCreated(db, goblin)`** — Vrai si un `persist` ou au moins deux `create` existent.
- **`getActionsByIds(db, goblinIds)`** — Dernier `persist` des goblins donnés.
- **`hasActions(db, goblinIds)`** — Vrai si chacun a un `persist`.

#### Méthodes publiques : bases et transactions

- **`init(db)`** — Ouvre la base et rafraîchit une fois les embeddings en arrière-plan.
- **`begin(db)`**, **`immediate(db)`**, **`exclusive(db)`** — Démarrent une transaction.
- **`commit(db)`** — Valide puis envoie les notifications retenues.
- **`rollback(db)`** — Annule la transaction.
- **`restore(dbSrc, dbDst, timestamp)`** — Copie la base et supprime les actions postérieures à `timestamp`. Si les deux noms sont identiques, une branche de sauvegarde est créée avant la troncature.
- **`branch(db)`** — Renomme la base avec un suffixe horodaté.
- **`getBranchedDbName(db)`** — Construit ce nom (usage interne).
- **`branches()`** — Retourne `{[db]: {branches: [...]}}`.
- **`dump(dbName, dbDst, timestamp)`** — Exporte vers une autre base (voir les limites connues).
- **`getLocation()`** — Répertoire des bases.
- **`usable()`** — Disponibilité de SQLite.
- **`sync()`** — Sans effet actuellement.
- **`dispose()`** — Ferme les pools, se désabonne, optimise et ferme les bases.

#### Méthodes publiques : synchronisation

- **`getDataForSync(db)`** — Retourne `{stagedActions, commitIds}`.
- **`prepareDataForSync(db, rows, zero)`** — Affecte le commitId zéro, ou `NULL`, aux `rowid` donnés.
- **`updateActionsAfterSync(db, serverCommitId, rows)`** — Affecte le commitId du serveur.
- **`getAllStagedActions(db)`** — Actions non commitées précédant un `persist`.
- **`getZeroActions(db)`** — Actions hors `persist` au commitId zéro.
- **`revert(db, goblin)`** — Supprime les actions non commitées après le dernier `persist`.
- **`countPersistsFrom(db)`** — Nombre total de `persist`.
- **`countNewPersistsFrom(db, commitId)`** — Nombre de `persist` après ce commit.
- **`hasCommitId(db, commitId)`** — Booléen.
- **`getLastCommitId(db)`** — `{commitId}` du dernier `persist` commité, hors commitId zéro.
- **`getSomeCommitIds(db)`** — Échantillon de commitIds à des positions dérivées de `checkpointMod` (par exemple 1000, 100, 10 et 1), plus le dernier checkpoint.
- **`getPersistFromRange(db, fromCommitId, toCommitId, toInclusive)`** — Retourne `{xcraftStream, routingKey}`.
- **`getAllPersist(db)`** — Retourne `{xcraftStream, routingKey, count}`, ou `{count: 0}`.
- **`bootstrapActions(db, streamId, routingKey, rename, count)`** — Reconstruit la base depuis un flux.

#### Méthodes publiques : extensions et maintenance

- **`registerLastActionTriggers(actorType, onInsertTopic, onUpdateTopic, onDeleteTopic)`** — Enregistre des topics. Exige `enableFTS`.
- **`unregisterLastActionTriggers(...)`** — Retire ces topics.
- **`loadMiddleware(middlewarePath)`** — Charge un middleware, sauf si le fichier est déjà en cache. Le dernier ajouté s'exécute en premier.
- **`sweep(dbs, max=10, days=30, checkpoints=100)`** — Nettoie les checkpoints puis les autres actions. Retourne `{[db]: changes}`.
- **`sweepByMaxCount(dbs, max)`** — Conserve `max` `persist` par goblin.
- **`refreshEmbeddings(dbs)`** — Sans `dbs`, traite les bases vectorielles déjà ouvertes.

La méthode interne `_setIndices(db, indices, type)` déclare des index JSON sur les champs d'état. Ils sont créés à l'ouverture d'une base avec FTS.

### `lib/soulSweeper.js`

`SoulSweeper(sqlite, name, withCommits=true)`. Si `withCommits` est vrai, seuls les `persist` commités servent au nettoyage par nombre et par date. Le checkpoint de la base est exclu de ces deux stratégies. Toutes les méthodes sont en simulation (`dryrun=true`) par défaut.

- **`sweepByCount(count=4, dryrun=true)`** — Conserve les `count` derniers `persist` (1 à 100) et les actions intermédiaires.
- **`sweepByDatetime(datetime=now, dryrun=true)`** — Purge l'historique ancien, en gardant le dernier `persist` antérieur à la date et la suite.
- **`sweepForDays(days=30, max=10, dryrun=true)`** — Combine les deux stratégies.
- **`sweepCheckpoints(limit, dryrun=true)`** — Pour le checkpoint, supprime les actions hors `persist` et les `persist` commités au-delà des `limit` derniers. `limit` est un entier d'au moins 1.

### `lib/streamSQL.js`

- **`ReadableSQL(stmt, params, wait=null)`** — Lit par lots JSON, 64 lignes au départ. Le lot est divisé par deux au-delà de 128 000 octets et doublé sous 32 000. `abort()` interrompt la lecture.
- **`WritableSQL(insertStmt, beginStmt, commitStmt, wait, step=1024, progressCb)`** — Insère les lots et renouvelle la transaction tous les `step` chunks.

### `lib/streamPort.js`

- **`MessagePortWritable`** — Envoie à la demande du lecteur, par transfert si possible, sinon par copie. Un contrôle toutes les 10 s détruit le stream (`WriterTimeoutError`) après un silence trop long.
- **`MessagePortReadable`** — Demande les chunks et propage les erreurs.

### `lib/index.js`

Exporte l'instance unique de `Cryo`.

### `lib/endpoints/googleQueue.js`

Définit `GOOGLE_APPLICATION_CREDENTIALS` à partir de `resourcesPath` et `authFile`. Sa méthode `freeze` publie le résultat avec ordonnancement des messages et les attributs `origin`, `publish_timestamp`, `timestamp`, `goblin` et `version` disponibles. Les erreurs de publication sont journalisées.

### `lib/sqlite-vector/loader.js`

- **`getLoadablePath()`** — Chemin de l'extension, compatible avec `app.asar.unpacked`.
- **`load(db)`** — Charge l'extension.
- **`initialize(db, {dimensions, vecFunc})`** — Configure la colonne en distance cosinus, type `INT8` pour `vec_int8`, sinon `FLOAT32`.

### `lib/workers/insert.js`

- **`populate`** — Remplit FTS et VEC, crée les index et lance `ANALYZE`.
- **`embed`** — Remplace les vecteurs d'un document dans une transaction.
- **`refreshEmbeddings`** — Réindexe les documents obsolètes.
- **`bootstrap`** — Insère les lignes reçues, par pas de 64 chunks.

### `lib/workers/retrieve.js`

Ouvre la base en lecture seule.

- **`getAllPersist`** — Dernier `persist` commité de chaque goblin.
- **`getPersistFromRange`** — Sans `fromCommitId`, derniers `persist` jusqu'à `toCommitId`. Sinon, derniers `persist` de l'intervalle, avec `toCommitId` inclus selon `toInclusive`. Le commit de départ est exclu.

### Tests

- **`test/soulSweeper.spec.js`** — Tests unitaires des stratégies de nettoyage, checkpoints compris. Les tests sur base réelle sont désactivés.
- **`test/vector.spec.js`** — Schéma de `embeddings`, recherche par distance, filtres et suppression.

## Licence

Ce module est distribué sous [licence MIT](./LICENSE).

---

[xcraft-core-book]: https://github.com/Xcraft-Inc/xcraft-core-book
[xcraft-core-bus]: https://github.com/Xcraft-Inc/xcraft-core-bus
[xcraft-core-etc]: https://github.com/Xcraft-Inc/xcraft-core-etc
[xcraft-core-fs]: https://github.com/Xcraft-Inc/xcraft-core-fs
[xcraft-core-goblin]: https://github.com/Xcraft-Inc/xcraft-core-goblin
[xcraft-core-host]: https://github.com/Xcraft-Inc/xcraft-core-host
[xcraft-core-log]: https://github.com/Xcraft-Inc/xcraft-core-log
[xcraft-core-server]: https://github.com/Xcraft-Inc/xcraft-core-server
[xcraft-core-stones]: https://github.com/Xcraft-Inc/xcraft-core-stones
[xcraft-core-transport]: https://github.com/Xcraft-Inc/xcraft-core-transport
[xcraft-core-utils]: https://github.com/Xcraft-Inc/xcraft-core-utils

_Ce contenu a été généré par IA_
