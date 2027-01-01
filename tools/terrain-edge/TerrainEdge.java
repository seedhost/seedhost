package org.seedhost.terrain;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/**
 * SeedGen 0.3.1 skips a square of chunks, but the client renders a rounded
 * footprint. Fill the exposed corners. Only change its LOD exclusion mask:
 * no changes to server tickets, Minecraft distances, or the player's saves.
 * Ignore a missing target when the player has disabled SeedGen.
 */
@Pseudo
@Mixin(targets = "mobius.voxyseedgen.voxy.SeedFill", remap = false)
abstract class TerrainEdge {
    @Redirect(method = "chunksInView(II)J", at = @At(value = "INVOKE", target = "Ljava/lang/Math;max(II)I"), require = 0)
    private int seedhost$nearDistance(int dx, int dz) {
        // Overlap by one chunk: a just-touching mask still leaves a thin seam
        // across water at the cardinal edges of the view.
        return 1 + (int) Math.ceil(Math.sqrt((double) dx * dx + (double) dz * dz));
    }
}
