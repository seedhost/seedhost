package org.seedhost.terrain;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/** Join coarse ocean tiles to the full-detail sea surface in Voxy 0.2.20-beta.
 * Only adjust client vertices, never the terrain, upstream jars or cached LODs. */
@Pseudo
@Mixin(targets = "me.cortex.voxy.client.core.gl.shader.ShaderLoader", remap = false)
abstract class OceanEdge {
    @Inject(method = "parse(Ljava/lang/String;)Ljava/lang/String;", at = @At("RETURN"), cancellable = true, require = 0)
    private static void seedhost$water(String name, CallbackInfoReturnable<String> result) {
        if (!"voxy:lod/gl46/quads3.vert".equals(name)) return;
        String src = result.getReturnValue();
        String anchor = "quad.basePoint = (quadStart*lodScale)+vec3(baseSection<<5);";
        if (src == null || !src.contains(anchor) || src.indexOf(anchor) != src.lastIndexOf(anchor)
                || !src.contains("uint customId;") || !src.contains("bool modelIsTranslucent(")
                || !src.contains("float lodScale = 1<<lodLevel;") || !src.contains(" - baseSectionPos;")
                || !src.contains("vec3 quadStart = extractPos(rawQuad);") || !src.contains("ivec2 quadSize = extractSize(rawQuad);")
                || !src.contains("vec4 faceSize = getFaceSize(faceData);") || !src.contains("extractFaceIndentation(faceData)")) return;

        // Photon 1.4 assigns 10001 to water. Coarse cells round the standard
        // ocean up to 64 and multiply the water inset by the cell width.
        // Restore 63 minus the original inset, and shorten just the matching
        // vertical faces at their upper edge so they cannot protrude above it.
        result.setReturnValue(src.replace(anchor, anchor + "\n" + """
                if (lodLevel > 0u && model.customId == 10001u && modelIsTranslucent(model) && face != 0u) {
                    float sectionY = float((baseSection.y + baseSectionPos.y) << 5);
                    float top = extractPos(rawQuad).y + (face == 1u ? 1.0 : float(face < 4u ? quadSize.y : quadSize.x));
                    if (sectionY + top * lodScale == 64.0) {
                        float inset = extractFaceIndentation(model.faceData[1]);
                        if (face == 1u) {
                            quad.basePoint.y += (lodScale - 1.0) * inset - 1.0;
                        } else {
                            float trim = (1.0 + inset) / lodScale;
                            #ifdef USE_SINGLE_TRI
                            trim *= 2.0;
                            #endif
                            if (face < 4u) faceSize.w -= trim;
                            else faceSize.y -= trim;
                        }
                    }
                }
            """));
    }
}
