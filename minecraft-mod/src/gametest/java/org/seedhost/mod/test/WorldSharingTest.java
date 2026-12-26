package org.seedhost.mod.test;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.stream.Stream;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.blaze3d.platform.InputConstants;

import net.fabricmc.fabric.api.client.gametest.v1.FabricClientGameTest;
import net.fabricmc.fabric.api.client.gametest.v1.context.ClientGameTestContext;
import net.fabricmc.fabric.api.client.gametest.v1.context.TestSingleplayerContext;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.client.gui.screens.ConfirmScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;

/** Presses the real button in a real world, for a PC without the app, with an old app, and with a ready one. */
public final class WorldSharingTest implements FabricClientGameTest {
	private static final String BUTTON = "seedhost.button";

	@Override
	public void runTest(ClientGameTestContext context) {
		try {
			run(context);
		} catch (IOException error) {
			throw new UncheckedIOException(error);
		}
	}

	private static void run(ClientGameTestContext context) throws IOException {
		Path folder = FabricLoader.getInstance().getGameDir().resolve("handoff").toAbsolutePath();
		Files.createDirectories(folder);
		for (Path old : list(folder)) Files.delete(old);
		System.setProperty("seedhost.test.folder", folder.toString());

		// Not closed at the end: the button itself saves and closes the world.
		TestSingleplayerContext world = context.worldBuilder().create();
		world.getServer().runCommand("setblock 0 100 0 minecraft:diamond_block");
		world.getServer().runCommand("give @a minecraft:nether_star 7");
		context.waitTicks(20);
		Path save = world.getWorldSave().getSaveDirectory().toAbsolutePath().normalize();

		System.setProperty("seedhost.test.installed", "false");
		context.getInput().pressKey(InputConstants.KEY_ESCAPE);
		context.waitForScreen(PauseScreen.class);
		context.waitTicks(5);
		context.takeScreenshot("1-pause-menu");
		noOverlap(context);
		context.clickScreenButton(BUTTON);
		context.waitForScreen(ConfirmScreen.class);
		context.takeScreenshot("2-app-missing");
		context.clickScreenButton("gui.cancel");
		context.waitForScreen(PauseScreen.class);

		System.setProperty("seedhost.test.installed", "true");
		context.clickScreenButton(BUTTON);
		context.waitForScreen(ConfirmScreen.class);
		context.takeScreenshot("3-app-outdated");
		context.clickScreenButton("gui.cancel");
		context.waitForScreen(PauseScreen.class);

		Files.writeString(folder.resolve("app.json"), "{\"format\":1}");
		context.clickScreenButton(BUTTON);
		context.waitForScreen(ConfirmScreen.class);
		context.takeScreenshot("4-confirm");
		context.getInput().resizeWindow(1920, 1080);
		context.waitTicks(4);
		context.takeScreenshot("page-confirm");
		context.getInput().resizeWindow(854, 480);
		context.waitTicks(4);
		context.clickScreenButton("gui.cancel");
		context.waitForScreen(PauseScreen.class);
		check(requests(folder).isEmpty(), "Cancel must not hand anything over");
		check(context.computeOnClient(client -> client.hasSingleplayerServer()), "Cancel must keep the world open");

		context.clickScreenButton(BUTTON);
		context.waitForScreen(ConfirmScreen.class);
		context.clickScreenButton("seedhost.share.yes");
		// The test harness closes the world a tick later than the game does, over the title screen; put that back.
		context.waitFor(client -> !requests(folder).isEmpty(), 600);
		context.setScreen(TitleScreen::new);

		List<Path> requests = requests(folder);
		check(requests.size() == 1, "one request, found " + requests);
		JsonObject request = JsonParser.parseString(Files.readString(requests.getFirst())).getAsJsonObject();
		System.out.println("SEEDHOST_REQUEST " + request);
		check(Path.of(request.get("worldDir").getAsString()).equals(save), "world folder " + request + " is " + save);
		check(!context.computeOnClient(client -> client.hasSingleplayerServer()), "the world is closed");
		try (FileChannel lock = FileChannel.open(save.resolve("session.lock"), StandardOpenOption.WRITE); FileLock held = lock.tryLock()) {
			check(held != null, "the world's lock is free");
		}
	}

	/** The new button must not sit on another one, or off the screen, at any window size. */
	private static void noOverlap(ClientGameTestContext context) {
		for (int[] size : new int[][] {{640, 480}, {854, 480}, {1280, 720}, {1920, 1080}}) {
			context.getInput().resizeWindow(size[0], size[1]);
			context.waitTicks(4);
			String problem = context.computeOnClient(client -> {
				var screen = client.gui.screen();
				var widgets = net.fabricmc.fabric.api.client.screen.v1.Screens.getWidgets(screen);
				var ours = widgets.getLast();
				if (!ours.getMessage().getString().startsWith("Keep going")) return "the button is missing";
				if (ours.getY() < 0 || ours.getBottom() > screen.height) return "off the screen: " + ours.getBottom() + " of " + screen.height;
				for (var other : widgets) {
					if (other != ours && other.getRectangle().overlaps(ours.getRectangle())) return "covers " + other.getMessage().getString();
				}
				return null;
			});
			check(problem == null, size[0] + "x" + size[1] + ": " + problem);
			if (size[0] == 640) context.takeScreenshot("1-pause-menu-small");
			if (size[0] == 1920) context.takeScreenshot("page-pause-menu");
		}
		context.getInput().resizeWindow(854, 480);
		context.waitTicks(4);
	}

	private static List<Path> list(Path folder) {
		try (Stream<Path> files = Files.list(folder)) {
			return files.toList();
		} catch (IOException error) {
			throw new UncheckedIOException(error);
		}
	}

	private static List<Path> requests(Path folder) {
		return list(folder).stream().filter(file -> file.toString().endsWith(".json") && !file.endsWith("app.json")).toList();
	}

	private static void check(boolean ok, String message) {
		if (!ok) throw new AssertionError(message);
	}
}
