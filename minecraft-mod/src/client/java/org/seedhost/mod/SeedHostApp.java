package org.seedhost.mod;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Finds and opens the SeedHost desktop app on this PC. */
final class SeedHostApp {
	private static final String WEBSITE = "https://seedhost.org/?utm_source=curseforge&utm_medium=mod&utm_campaign=world_button";
	private static final boolean WINDOWS = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
	private static final Pattern COMMAND = Pattern.compile("REG_SZ\\s+\"([^\"]+\\.exe)\"", Pattern.CASE_INSENSITIVE);

	enum Status { READY, OUTDATED, MISSING }

	static final class OpenFailed extends IOException {
		OpenFailed(Throwable cause) {
			super(cause);
		}
	}

	private SeedHostApp() {
	}

	/** Where the app looks for requests: its default data folder, also when its data was moved elsewhere. */
	static Path handoffFolder() {
		String test = System.getProperty("seedhost.test.folder");
		if (test != null) return Path.of(test);
		String base = System.getenv(WINDOWS ? "APPDATA" : "XDG_CONFIG_HOME");
		Path config = base == null || base.isBlank() ? Path.of(System.getProperty("user.home"), WINDOWS ? "AppData/Roaming" : ".config") : Path.of(base);
		return config.resolve("SeedHost").resolve("world-handoff");
	}

	static Status status() {
		if (!handlesLinks()) return Status.MISSING;
		// The app leaves this note once it understands links from this mod.
		return Files.isRegularFile(handoffFolder().resolve("app.json")) ? Status.READY : Status.OUTDATED;
	}

	private static boolean handlesLinks() {
		String test = System.getProperty("seedhost.test.installed");
		if (test != null) return Boolean.parseBoolean(test);
		try {
			if (WINDOWS) {
				Matcher found = COMMAND.matcher(run("reg", "query", "HKCU\\Software\\Classes\\seedhost\\shell\\open\\command", "/ve"));
				return found.find() && Files.isRegularFile(Path.of(found.group(1)));
			}
			return !run("xdg-mime", "query", "default", "x-scheme-handler/seedhost").isBlank();
		} catch (IOException | InvalidPathException error) {
			return false;
		}
	}

	private static String run(String... command) throws IOException {
		Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
		try {
			process.getOutputStream().close();
			if (!process.waitFor(3, TimeUnit.SECONDS)) throw new IOException("No answer from " + command[0]);
			return process.exitValue() == 0 ? new String(process.getInputStream().readAllBytes()) : "";
		} catch (InterruptedException error) {
			Thread.currentThread().interrupt();
			throw new IOException(error);
		} finally {
			process.destroy();
		}
	}

	static void open(UUID request) throws OpenFailed {
		if (System.getProperty("seedhost.test.folder") != null) return;
		launch("seedhost://import-world?id=" + request);
	}

	static void openWebsite() throws OpenFailed {
		launch(WEBSITE);
	}

	/** Minecraft's own link opener is for web pages and changes between versions, so ask the system directly. */
	private static void launch(String link) throws OpenFailed {
		try {
			(WINDOWS ? new ProcessBuilder("rundll32", "url.dll,FileProtocolHandler", link) : new ProcessBuilder("xdg-open", link))
					.redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start();
		} catch (IOException error) {
			throw new OpenFailed(error);
		}
	}
}
