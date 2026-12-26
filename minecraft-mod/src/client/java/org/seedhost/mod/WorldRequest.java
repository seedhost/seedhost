package org.seedhost.mod;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.UUID;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import net.fabricmc.loader.api.FabricLoader;
import net.fabricmc.loader.api.ModContainer;
import net.fabricmc.loader.api.metadata.ModEnvironment;
import net.fabricmc.loader.api.metadata.ModOrigin;
import net.minecraft.SharedConstants;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.world.level.storage.LevelResource;

/**
 * What the app needs to know about one world. It goes into a file in the app's own folder; the link that opens the
 * app carries only the file's id. Nothing is sent over the network.
 */
record WorldRequest(Path world, String name, String gameMode, String difficulty, boolean hardcore) {
	static WorldRequest of(IntegratedServer server) {
		var data = server.getWorldData();
		return new WorldRequest(server.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize(), data.getLevelName(),
				data.getGameType().getName(), data.getDifficulty().getSerializedName(), data.isHardcore());
	}

	/** Jars of the mods a server could load. Mods inside other mods come along with them. */
	private static List<Path> mods() {
		return FabricLoader.getInstance().getAllMods().stream()
				.filter(mod -> mod.getContainingMod().isEmpty() && mod.getMetadata().getEnvironment() != ModEnvironment.CLIENT)
				.map(ModContainer::getOrigin)
				.filter(origin -> origin.getKind() == ModOrigin.Kind.PATH)
				.flatMap(origin -> origin.getPaths().stream())
				.map(path -> path.toAbsolutePath().normalize())
				.filter(path -> path.toString().endsWith(".jar") && !isGame(path) && Files.isRegularFile(path))
				.distinct().toList();
	}

	/** Minecraft, Java and the loader are listed as mods too; the server has its own. */
	private static boolean isGame(Path path) {
		return FabricLoader.getInstance().getAllMods().stream()
				.filter(mod -> List.of("minecraft", "java", "fabricloader").contains(mod.getMetadata().getId()) && mod.getOrigin().getKind() == ModOrigin.Kind.PATH)
				.flatMap(mod -> mod.getOrigin().getPaths().stream())
				.anyMatch(game -> game.toAbsolutePath().normalize().equals(path));
	}

	/** Write the request in one step, so the app never sees half of it. Returns its id. */
	UUID write(Path folder) throws IOException {
		UUID id = UUID.randomUUID();
		JsonObject json = new JsonObject();
		json.addProperty("format", 1);
		json.addProperty("createdAt", System.currentTimeMillis());
		json.addProperty("worldDir", this.world.toString());
		json.addProperty("worldName", this.name);
		json.addProperty("gameVersion", SharedConstants.getCurrentVersion().id());
		json.addProperty("loader", "fabric");
		json.addProperty("gameMode", this.gameMode);
		json.addProperty("difficulty", this.difficulty);
		json.addProperty("hardcore", this.hardcore);
		JsonArray mods = new JsonArray();
		mods().forEach(path -> mods.add(path.toString()));
		json.add("mods", mods);
		Files.createDirectories(folder);
		Path draft = folder.resolve(id + ".json.tmp");
		Files.writeString(draft, json.toString(), StandardCharsets.UTF_8);
		Files.move(draft, folder.resolve(id + ".json"), StandardCopyOption.ATOMIC_MOVE);
		return id;
	}
}
