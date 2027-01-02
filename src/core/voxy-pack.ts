import { shaderSettingsFiles } from './server-optimize.js';
import { seedBuild } from './voxy-sharing.js';
import { terrainEdgeJar } from './terrain-edge.generated.js';
import path from 'node:path';
import { mkdir, lstat, readFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { durableWriteFile } from './atomic-fs.js';
import { clientMetadata } from './mod-preflight.js';
import type { ClientPackContents } from './mrpack.js';
import type { ModrinthClient, ModVersionFile } from './modrinth.js';

// Published Modrinth files, not latest: a newer Iris or Sodium can break Voxy.
const builds: Record<string, Record<string, ModVersionFile & { versionId: string }>> = {
  "26.3": {
    "fabric-api": {
      "versionId": "uim1dISX",
      "filename": "fabric-api-0.170.0+26.3.jar",
      "url": "https://cdn.modrinth.com/data/P7dR8mSH/versions/uim1dISX/fabric-api-0.170.0%2B26.3.jar",
      "sha512": "a6788f663f7ab3744611952a1515d61373beb09d8db2f2646003c0260773da8300f6081eb8b67d485a2a7472b42093b85fb8fade63c4cd0284e24c755c49e854",
      "size": 1838256
    },
    "iris": {
      "versionId": "vTN4NRGW",
      "filename": "iris-fabric-1.11.7+mc26.3.jar",
      "url": "https://cdn.modrinth.com/data/YL57xq9U/versions/vTN4NRGW/iris-fabric-1.11.7%2Bmc26.3.jar",
      "sha512": "d8d3312f77fc52a48e4a6cd836fda33669bdebcb4de0b8c0d30adc808b287330a533e0baef355cc1ce6336a26851d9775369a802a4666b7b7a6266af20088f42",
      "size": 2850938
    },
    "sodium": {
      "versionId": "bAZQdGpg",
      "filename": "sodium-fabric-0.9.2+mc26.3.jar",
      "url": "https://cdn.modrinth.com/data/AANobbMI/versions/bAZQdGpg/sodium-fabric-0.9.2%2Bmc26.3.jar",
      "sha512": "f3f260f204b8ce5e8777c2c73f537956755ec61f3817b0b78b5e5568e8aa40f14891f146475075109747665c7c88a45ca0ca9a8df3c68d79c58ecdaa8d8c4b93",
      "size": 1908068
    },
    "voxy": {
      "versionId": "iIrM8ZKQ",
      "filename": "voxy-0.2.20-beta.jar",
      "url": "https://cdn.modrinth.com/data/fxxUqruK/versions/iIrM8ZKQ/voxy-0.2.20-beta.jar",
      "sha512": "ab502017b3241e1307717ca426ba564f1450ddb7d9d37e95759e57ee5edc7cb014aa48628f51f6010ffd2a410dadf1f4eea7ba86c0da6233059c0a6120157a01",
      "size": 12668812
    },
    "photon": {
      "versionId": "BnGklH5y",
      "filename": "photon_v1.4.zip",
      "url": "https://cdn.modrinth.com/data/lLqFfGNs/versions/BnGklH5y/photon_v1.4.zip",
      "sha512": "2dec87084dccf91a72a06235ecbfb3627f066699b5f70583f06077cba61433aedbfa6af28eb68bf1cdc726149cc3d9a587517cfab59e6a24e9d6a40b6874d655",
      "size": 3857333
    }
  },
  "26.2": {
    "fabric-api": {
      "versionId": "DObWGuFb",
      "filename": "fabric-api-0.161.2+26.2.jar",
      "url": "https://cdn.modrinth.com/data/P7dR8mSH/versions/DObWGuFb/fabric-api-0.161.2%2B26.2.jar",
      "sha512": "65591eb493e3061a1b1a626ccd97af6f40cf7d5884eea1a7ec98200b026028090ab9b922ad1f4287a1e4ada213979f928467dc474ad70e655c1a48ef462f8271",
      "size": 2574552
    },
    "iris": {
      "versionId": "gxZWWnKH",
      "filename": "iris-fabric-1.11.4+mc26.2.jar",
      "url": "https://cdn.modrinth.com/data/YL57xq9U/versions/gxZWWnKH/iris-fabric-1.11.4%2Bmc26.2.jar",
      "sha512": "dee955580976aebc92373f5c2d88398ad1019b043c6254a41fe7ab8a6ca3a5ff29d58df2b22ec43a31198beb769e814658eef06fbf980066a2e2c216eeafd32a",
      "size": 2821616
    },
    "sodium": {
      "versionId": "xJZxADzI",
      "filename": "sodium-fabric-0.9.2+mc26.2.jar",
      "url": "https://cdn.modrinth.com/data/AANobbMI/versions/xJZxADzI/sodium-fabric-0.9.2%2Bmc26.2.jar",
      "sha512": "9b7a7aade8824543ce2a804fddfd04e37f57d1f91c00574e7dc87e554eb1835d888313ee6f715a7599bd729840cf01fd74e02aeae87b4e5a3c10c34a016e407c",
      "size": 1885572
    },
    "voxy": {
      "versionId": "LzyXnE51",
      "filename": "voxy-0.2.19-beta.jar",
      "url": "https://cdn.modrinth.com/data/fxxUqruK/versions/LzyXnE51/voxy-0.2.19-beta.jar",
      "sha512": "9071acefff00f952b049134f7ee8b5c8be27646ade992274f9a32e4adf7ad0932f9755530fa212a8e65cc23b3ed5dc643af139be83fcb89c778d8c8e723b9c3a",
      "size": 12662161
    },
    "photon": {
      "versionId": "BnGklH5y",
      "filename": "photon_v1.4.zip",
      "url": "https://cdn.modrinth.com/data/lLqFfGNs/versions/BnGklH5y/photon_v1.4.zip",
      "sha512": "2dec87084dccf91a72a06235ecbfb3627f066699b5f70583f06077cba61433aedbfa6af28eb68bf1cdc726149cc3d9a587517cfab59e6a24e9d6a40b6874d655",
      "size": 3857333
    }
  },
  "26.1.2": {
    "fabric-api": {
      "versionId": "eWibLX0f",
      "filename": "fabric-api-0.155.5+26.1.2.jar",
      "url": "https://cdn.modrinth.com/data/P7dR8mSH/versions/eWibLX0f/fabric-api-0.155.5%2B26.1.2.jar",
      "sha512": "297dca1f8aa84856cf828704da4507c538d2d81242b28ccac75729de72a4fcbd0bde724e8909d4fb95b47311a17fa391d1e81112594af25bfa1093801c78a6ff",
      "size": 2521361
    },
    "iris": {
      "versionId": "sZbVsl2Q",
      "filename": "iris-fabric-1.11.4+mc26.1.2.jar",
      "url": "https://cdn.modrinth.com/data/YL57xq9U/versions/sZbVsl2Q/iris-fabric-1.11.4%2Bmc26.1.2.jar",
      "sha512": "d99b309d282edb1266dfbdfeda792beba1f808334489604818d6b298c328393dcd7eb5b28a56cea14c9cf8e4eb9c088cb2e80b228b3427a836d154a368b1bcb9",
      "size": 2792203
    },
    "sodium": {
      "versionId": "vf7UgZpC",
      "filename": "sodium-fabric-0.9.1+mc26.1.2.jar",
      "url": "https://cdn.modrinth.com/data/AANobbMI/versions/vf7UgZpC/sodium-fabric-0.9.1%2Bmc26.1.2.jar",
      "sha512": "bf7e242a4df5a70be567ad58e262eea7db54b92333994331b57dc13f2ed36e22d1cf6609e4e76582d3173d5ffdcde9534441164bc9b70560f3d764affcc16ad3",
      "size": 1889595
    },
    "voxy": {
      "versionId": "Zt3LPI0b",
      "filename": "voxy-0.2.18-beta-26.1.2.jar",
      "url": "https://cdn.modrinth.com/data/fxxUqruK/versions/Zt3LPI0b/voxy-0.2.18-beta-26.1.2.jar",
      "sha512": "2683d18f0675d9154fc37629903dbe15072bb0482b0882f89a3e8b96ca06d360b99aa86432f1e3a06bee3311efa764d9812e0c5e4735f83866439b1e1f5e17d7",
      "size": 12658666
    },
    "photon": {
      "versionId": "BnGklH5y",
      "filename": "photon_v1.4.zip",
      "url": "https://cdn.modrinth.com/data/lLqFfGNs/versions/BnGklH5y/photon_v1.4.zip",
      "sha512": "2dec87084dccf91a72a06235ecbfb3627f066699b5f70583f06077cba61433aedbfa6af28eb68bf1cdc726149cc3d9a587517cfab59e6a24e9d6a40b6874d655",
      "size": 3857333
    }
  },
  "1.21.11": {
    "fabric-api": {
      "versionId": "aBAd8A8F",
      "filename": "fabric-api-0.141.7+1.21.11.jar",
      "url": "https://cdn.modrinth.com/data/P7dR8mSH/versions/aBAd8A8F/fabric-api-0.141.7%2B1.21.11.jar",
      "sha512": "23758d496268e905b228311dd61fe1c5409323f5ae703d618bce47f50553d1bd882aec218a831079ebf98702646a5f1e12a2c50746a6a1e04c0ddccd8f267487",
      "size": 2426111
    },
    "iris": {
      "versionId": "ka9PDlsN",
      "filename": "iris-fabric-1.10.8+mc1.21.11.jar",
      "url": "https://cdn.modrinth.com/data/YL57xq9U/versions/ka9PDlsN/iris-fabric-1.10.8%2Bmc1.21.11.jar",
      "sha512": "f0cad4b6af593b6fc25738c4ef5a2b346125f9693d25a0d486858e54798d2ea87b24d1497e1bb4391729d7d9e490f42771f7fb468d4e1420e372d8643f9e2055",
      "size": 2807718
    },
    "sodium": {
      "versionId": "NFkjnzWE",
      "filename": "sodium-fabric-0.8.12+mc1.21.11.jar",
      "url": "https://cdn.modrinth.com/data/AANobbMI/versions/NFkjnzWE/sodium-fabric-0.8.12%2Bmc1.21.11.jar",
      "sha512": "17fdb8240670d069e9bb4d00cd3d17afe28ea3f7ea7daf27fd32844f302516e7a889686429db81f2c7b73ad4afce703cac8963a8c3943cfebf45d2c570bd8256",
      "size": 1905890
    },
    "voxy": {
      "versionId": "H3w2nVdU",
      "filename": "voxy-0.2.16-beta+1.21.11.jar",
      "url": "https://cdn.modrinth.com/data/fxxUqruK/versions/H3w2nVdU/voxy-0.2.16-beta%2B1.21.11.jar",
      "sha512": "d5159e2e745a9c50f16c67c54303b8a991dc5a1954e5cd7edc235c6f24ad2a045cb493e128717ed4e97352366ae83b03b3d73815342421e631c2a8995c48cccb",
      "size": 12620254
    },
    "photon": {
      "versionId": "BnGklH5y",
      "filename": "photon_v1.4.zip",
      "url": "https://cdn.modrinth.com/data/lLqFfGNs/versions/BnGklH5y/photon_v1.4.zip",
      "sha512": "2dec87084dccf91a72a06235ecbfb3627f066699b5f70583f06077cba61433aedbfa6af28eb68bf1cdc726149cc3d9a587517cfab59e6a24e9d6a40b6874d655",
      "size": 3857333
    }
  }
};

/** Overlay only on the outgoing game. Never edit the hosted world or the player's launcher settings. */
export async function voxyPack(pack: ClientPackContents, client: ModrinthClient, root: string, sharing = false) {
  const build = builds[pack.gameVersion];
  if (!build || pack.loader !== 'fabric') throw new Error(`Far terrain: no matched Voxy and Photon pack for ${pack.loader} ${pack.gameVersion}. Turn off Far terrain or use a supported Fabric version.`);
  const dir = path.join(root, 'voxy-v1', pack.gameVersion);
  for (const folder of [path.dirname(dir), dir]) {
    await mkdir(folder, { recursive: true });
    if ((await lstat(folder)).isSymbolicLink()) throw new Error('Cannot use a linked graphics cache.');
  }
  const metadata = await clientMetadata(pack.mods);
  const remove = new Set(metadata.filter(m => ['distanthorizons','seedgen','distanthorizonsseedgen','voxyseedgen','seedhost_terrain_edge'].includes(m.id)).map(m=>m.file));
  pack.mods = pack.mods.filter(m => !remove.has(m.name) && !/^distant[ ._-]*horizons/i.test(m.name));
  const seed = sharing && seedBuild(pack.gameVersion);
  if (seed) {
    // Reuse the pinned CDN version rather than exporting the server's settings or its seed.
    pack.mods = pack.mods.filter(m=>m.name !== seed.filename);
    const name = 'config/voxyseedgen.json', target = path.join(dir,'voxyseedgen.json');
    await durableWriteFile(target,JSON.stringify({serverGeneration:true, continuous:true, fillRadius:128, threads:3}));
    pack.files = pack.files.filter(f => f.name.toLowerCase() !== name);
    pack.files.push({name,path:target});
    // These corrections are specific to this SeedGen mask, Voxy vertex shader and
    // Photon water material. Leave player-provided renderers alone.
    const suppliedVoxy = metadata.some(m => m.id === 'voxy' && pack.mods.some(p => p.name === m.file && p.clientSide !== 'unsupported'));
    if (!suppliedVoxy && pack.gameVersion === '26.3' && seed.versionId === 'rTy1nXtO'
        && build.voxy?.versionId === 'iIrM8ZKQ' && build.photon?.versionId === 'BnGklH5y') {
      const name = 'seedhost-terrain-edge-1.0.1.jar', filePath = path.join(dir, name);
      await durableWriteFile(filePath, terrainEdgeJar);
      pack.mods.push({ name, filePath, clientSide: 'required', clientOnly: true });
    }
  }
  for (const [id, file] of Object.entries(seed ? {...build,voxyseedgen:seed} : build)) {
    if (id !== 'photon' && metadata.some(m => m.id === id && pack.mods.some(p => p.name === m.file && p.clientSide !== 'unsupported'))) continue;
    let source = path.join(dir, file.filename);
    const info = await lstat(source).catch(() => null);
    if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error(`Cannot safely read ${file.filename}.`);
    if (!info || info.size !== file.size || createHash('sha512').update(await readFile(source)).digest('hex') !== file.sha512) {
      if (info) await unlink(source); // Modrinth publishes exclusively; only discard a failed cache entry.
      try { source = await client.download(file, dir); }
      catch (cause) { throw new Error(`Could not download or verify ${file.filename} for Far terrain. Check your connection and retry.`, { cause }); }
    }
    if (id === 'photon') {
      const shader = `shaderpacks/${file.filename}`;
      const configs = { ...Object.fromEntries(shaderSettingsFiles(file.filename, 'iris', true).map(({name,text})=>[name,text])),
        'config/voxy-config.json': JSON.stringify({enabled:true,enable_rendering:true,ingest_enabled:true,section_render_distance:8,service_threads:2}) };
      const replace = new Set([shader,...Object.keys(configs)].map(n=>n.toLowerCase()));
      pack.files = pack.files.filter(f => !replace.has(f.name.toLowerCase()));
      pack.files.push({ name: shader, path: source });
      for (const [name, text] of Object.entries(configs)) {
        const target = path.join(dir,path.basename(name));
        await durableWriteFile(target, Buffer.from(text)); pack.files.push({ name, path: target });
      }
    } else pack.mods.push({name:file.filename, filePath:source, clientSide:'required', versionId:file.versionId});
  }
}
