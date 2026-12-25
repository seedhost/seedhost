package org.seedhost.mod;

import java.io.IOException;
import java.util.List;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.screen.v1.ScreenEvents;
import net.fabricmc.fabric.api.client.screen.v1.Screens;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.Tooltip;
import net.minecraft.client.gui.screens.AlertScreen;
import net.minecraft.client.gui.screens.ConfirmScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.network.chat.CommonComponents;
import net.minecraft.network.chat.Component;

/** Adds one button to the singleplayer pause menu that hands the world to the SeedHost desktop app. */
public final class SeedHostMod implements ClientModInitializer {
	private static final int ROW = 24;

	@Override
	public void onInitializeClient() {
		ScreenEvents.AFTER_INIT.register((minecraft, screen, width, height) -> {
			// Only the player's own world: on someone else's server there is no world here to share.
			if (screen instanceof PauseScreen pause && pause.showsPauseMenu() && minecraft.hasSingleplayerServer()) {
				addButton(minecraft, screen);
			}
		});
	}

	private static void addButton(Minecraft minecraft, Screen screen) {
		List<AbstractWidget> widgets = Screens.getWidgets(screen);
		AbstractWidget last = null;
		for (AbstractWidget widget : widgets) {
			if (widget instanceof Button && (last == null || widget.getBottom() > last.getBottom())) last = widget;
		}
		if (last == null) return;
		int width = 204;
		int y = Math.min(last.getY() + ROW, screen.height - 20);
		widgets.add(Button.builder(Component.translatable("seedhost.button"), button -> press(minecraft, screen))
				.bounds((screen.width - width) / 2, y, width, 20)
				.tooltip(Tooltip.create(Component.translatable("seedhost.button.tooltip")))
				.build());
	}

	private static void press(Minecraft minecraft, Screen pause) {
		switch (SeedHostApp.status()) {
			case MISSING -> askToGet(minecraft, pause, "seedhost.missing");
			case OUTDATED -> askToGet(minecraft, pause, "seedhost.outdated");
			case READY -> {
				IntegratedServer server = minecraft.getSingleplayerServer();
				if (server == null) return;
				Component message = Component.translatable("seedhost.share.message", server.getWorldData().getLevelName());
				minecraft.gui.setScreen(new ConfirmScreen(yes -> {
					if (yes) share(minecraft);
					else minecraft.gui.setScreen(pause);
				}, Component.translatable("seedhost.share.title"), message, Component.translatable("seedhost.share.yes"), CommonComponents.GUI_CANCEL));
			}
		}
	}

	private static void askToGet(Minecraft minecraft, Screen pause, String key) {
		minecraft.gui.setScreen(new ConfirmScreen(yes -> {
			minecraft.gui.setScreen(pause);
			if (!yes) return;
			try {
				SeedHostApp.openWebsite();
			} catch (SeedHostApp.OpenFailed error) {
				minecraft.keyboardHandler.setClipboard("https://seedhost.org");
			}
		}, Component.translatable(key + ".title"), Component.translatable(key + ".message"), Component.translatable("seedhost.get"), CommonComponents.GUI_CANCEL));
	}

	/** Save and close the world the way Save and Quit does, and only tell the app once every file is written. */
	private static void share(Minecraft minecraft) {
		IntegratedServer server = minecraft.getSingleplayerServer();
		if (server == null) return;
		WorldRequest request = WorldRequest.of(server);
		minecraft.disconnectFromWorld(Component.translatable("menu.savingLevel"));
		Thread.ofPlatform().daemon().name("SeedHost world sharing").start(() -> {
			String problem = null;
			try {
				while (!server.isShutdown()) Thread.sleep(50);
				SeedHostApp.open(request.write(SeedHostApp.handoffFolder()));
			} catch (SeedHostApp.OpenFailed error) {
				problem = "seedhost.failed.open";
			} catch (IOException error) {
				problem = "seedhost.failed.write";
			} catch (InterruptedException error) {
				return;
			}
			if (problem == null) return;
			Component message = Component.translatable("seedhost.failed.message", Component.translatable(problem));
			minecraft.execute(() -> minecraft.gui.setScreen(new AlertScreen(() -> minecraft.gui.setScreen(new TitleScreen()),
					Component.translatable("seedhost.failed.title"), message)));
		});
	}
}
