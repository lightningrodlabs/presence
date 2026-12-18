{
  description = "Flake for Holochain app development";

  inputs = {
    holonix.url = "github:holochain/holonix?ref=main-0.7";
    # The in-process conductor and Tauri dev shells for the stand-alone app
    # (apps/standalone). flake.lock pins the commit; Cargo.toml pins the same.
    runtime-tauri.url = "github:holochain/runtime-tauri";

    nixpkgs.follows = "holonix/nixpkgs";
    flake-parts.follows = "holonix/flake-parts";
  };

  outputs = inputs@{ flake-parts, ... }: flake-parts.lib.mkFlake { inherit inputs; } {
    systems = builtins.attrNames inputs.holonix.devShells;
    perSystem = { inputs', self', pkgs, system, ... }:
    let
      # The nixpkgs the runtime's webkit links against: GStreamer plugins must
      # come from the same GStreamer build.
      rpkgs = inputs.runtime-tauri.inputs.nixpkgs.legacyPackages.${system};
      # tauriDev's hook lists only base and good. WebKitGTK 2.52 also needs bad
      # (camera frames are blank without autovideoflip), libav and pipewire's
      # source (packages/signals-media/testbed/README.md, "GStreamer plugins").
      gstExtraPluginPath = rpkgs.lib.concatMapStringsSep ":" (p: "${p}/lib/gstreamer-1.0") [
        rpkgs.gst_all_1.gst-plugins-bad
        rpkgs.gst_all_1.gst-libav
        rpkgs.pipewire
      ];
    in {
      formatter = pkgs.nixpkgs-fmt;

      # The stand-alone app (apps/standalone): the runtime's Tauri desktop shell
      # plus this repo's default shell (Node, hc for the happ). tauriAndroid adds
      # the Android SDK/NDK, JDK and cargo-ndk.
      devShells.tauri = pkgs.mkShell {
        inputsFrom = [ inputs'.runtime-tauri.devShells.tauriDev self'.devShells.default ];
        # GStreamer headers for crates that link it (native screen capture,
        # apps/standalone/src-tauri/src/screen/, and spikes/screen-capture-g6).
        packages = [ rpkgs.gst_all_1.gstreamer.dev rpkgs.gst_all_1.gst-plugins-base.dev rpkgs.pkg-config ];
        shellHook = ''
          export PKG_CONFIG_PATH=${rpkgs.gst_all_1.gstreamer.dev}/lib/pkgconfig:${rpkgs.gst_all_1.gst-plugins-base.dev}/lib/pkgconfig''${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}
          export GST_PLUGIN_PATH_1_0=''${GST_PLUGIN_PATH_1_0:+$GST_PLUGIN_PATH_1_0:}${gstExtraPluginPath}
          # whisper-rs-sys: use its shipped bindings; this shell has no
          # libclang (apps/standalone/src-tauri/.cargo/config.toml).
          export WHISPER_DONT_GENERATE_BINDINGS=1
        '';
      };

      devShells.tauriAndroid = pkgs.mkShell {
        inputsFrom = [ inputs'.runtime-tauri.devShells.tauriAndroidDev self'.devShells.default ];
        shellHook = ''
          export WHISPER_DONT_GENERATE_BINDINGS=1
        '';
      };

      devShells.default = pkgs.mkShell {
        inputsFrom = [ inputs'.holonix.devShells ];

        packages = (with inputs'.holonix.packages; [
          holochain
          hc
          lair-keystore
          bootstrap-srv
          hc-scaffold
          hn-introspect
          rust # For Rust development, with the WASM target included for zome builds
        ]) ++ (with pkgs; [
          nodejs_22 # For UI development
          binaryen # For WASM optimisation
          # Add any other packages you need here
        ]);

        shellHook = ''
          export PS1='\[\033[1;34m\][holonix:\w]\$\[\033[0m\] '
        '';
      };
    };
  };
}
