package org.seedhost.terrain;

/** Exercise the packaged bytecode, not a second implementation of the mixin. */
public final class DistanceCheck extends TerrainEdge {
    public static void main(String[] args) throws ReflectiveOperationException {
        var distance = TerrainEdge.class.getDeclaredMethod("seedhost$nearDistance", int.class, int.class);
        distance.setAccessible(true);
        var instance = new DistanceCheck();
        // Run the actual optional hook. An unknown shader must be left untouched.
        var callback = org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable.class;
        var water = OceanEdge.class.getDeclaredMethod("seedhost$water", String.class, callback);
        water.setAccessible(true);
        String path = "voxy:lod/gl46/quads3.vert";
        String marker = "quad.basePoint = (quadStart*lodScale)+vec3(baseSection<<5);";
        String input = "uint customId; bool modelIsTranslucent(BlockModel m){} float lodScale = 1<<lodLevel; "
                + "ivec3 baseSection = origin - baseSectionPos; vec3 quadStart = extractPos(rawQuad); "
                + "ivec2 quadSize = extractSize(rawQuad); vec4 faceSize = getFaceSize(faceData); "
                + "float depthOffset = extractFaceIndentation(faceData); " + marker;
        for (String candidate : new String[]{input, marker, input + marker, input.replace("customId", "changed")}) {
            for (String shader : new String[]{path, "other:quads3.vert"}) {
                var result = new org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable<String>("parse", true, candidate);
                water.invoke(null, shader, result);
                boolean match = shader.equals(path) && candidate.equals(input);
                String output = result.getReturnValue();
                if (match ? !output.contains("model.customId == 10001u") || !output.contains("faceSize.w -= trim")
                          : result.isCancelled() || !candidate.equals(output)) throw new AssertionError("Unexpected shader edit: " + shader);
            }
        }
        System.out.println("Ocean shader selection OK");
        int checks = 0;
        for (int radius = 2; radius <= 32; radius++) {
            for (int x = -radius - 1; x <= radius + 1; x++) {
                for (int z = -radius - 1; z <= radius + 1; z++) {
                    boolean skipped = (int) distance.invoke(instance, Math.abs(x), Math.abs(z)) <= radius;
                    if (skipped != (x*x + z*z <= (radius - 1)*(radius - 1))) {
                        throw new AssertionError("Unexpected coverage at radius " + radius + ": " + x + "," + z);
                    }
                    checks++;
                }
            }
        }
        System.out.println("Near field coverage OK: " + checks + " positions across render distances 2..32");
    }
}
