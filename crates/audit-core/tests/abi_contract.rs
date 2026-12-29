use std::collections::BTreeSet;

use audit_core::{
    air_core_abi_version, air_core_capabilities, font, layout, render_plan, style, ABI_VERSION,
    CAP_FONT, CAP_LAYOUT, CAP_RENDER_PLAN, CAP_STYLE, CORE_EXPORT_NAMES, KNOWN_CAPABILITIES,
    LINKED_CAPABILITIES,
};

const ABI_MD: &str = include_str!("../ABI.md");
const README_MD: &str = include_str!("../README.md");

const EXPECTED_TOTAL_EXPORTS: usize = 109;

fn all_contract_exports() -> Vec<&'static str> {
    let mut names = Vec::with_capacity(EXPECTED_TOTAL_EXPORTS);
    names.extend_from_slice(&CORE_EXPORT_NAMES);
    names.extend_from_slice(layout::EXPORT_NAMES);
    names.extend_from_slice(style::EXPORT_NAMES);
    names.extend_from_slice(render_plan::EXPORT_NAMES);
    names.extend_from_slice(font::EXPORT_NAMES);
    names
}

#[test]
fn core_abi_version_is_one() {
    assert_eq!(ABI_VERSION, 1);
    assert_eq!(air_core_abi_version(), 1);
}

#[test]
fn bootstrap_capabilities_are_zero_and_within_known_mask() {
    let capabilities = air_core_capabilities();
    assert_eq!(LINKED_CAPABILITIES, 0, "bootstrap links no namespace yet");
    assert_eq!(capabilities, 0);
    assert_eq!(capabilities & !KNOWN_CAPABILITIES, 0);
    assert_eq!(KNOWN_CAPABILITIES, 0x0f);
    assert_eq!(KNOWN_CAPABILITIES.count_ones(), 4);
}

#[test]
fn capability_bits_are_single_distinct_bits_matching_namespace_modules() {
    let bits = [CAP_LAYOUT, CAP_STYLE, CAP_RENDER_PLAN, CAP_FONT];
    for (i, bit) in bits.iter().enumerate() {
        assert_eq!(bit.count_ones(), 1, "bit {i} must be a single bit");
        assert_eq!(*bit, 1 << i);
        for (j, other) in bits.iter().enumerate() {
            if i != j {
                assert_eq!(bit & other, 0, "bits {i} and {j} must not overlap");
            }
        }
    }
    assert_eq!(layout::CAPABILITY_BIT, CAP_LAYOUT);
    assert_eq!(style::CAPABILITY_BIT, CAP_STYLE);
    assert_eq!(render_plan::CAPABILITY_BIT, CAP_RENDER_PLAN);
    assert_eq!(font::CAPABILITY_BIT, CAP_FONT);
}

#[test]
fn namespace_export_counts_match_union_contract() {
    assert_eq!(CORE_EXPORT_NAMES.len(), 2);
    assert_eq!(layout::EXPORT_NAMES.len(), 34);
    assert_eq!(style::EXPORT_NAMES.len(), 15);
    assert_eq!(render_plan::EXPORT_NAMES.len(), 43);
    assert_eq!(font::EXPORT_NAMES.len(), 15);
    assert_eq!(
        CORE_EXPORT_NAMES.len()
            + layout::EXPORT_NAMES.len()
            + style::EXPORT_NAMES.len()
            + render_plan::EXPORT_NAMES.len()
            + font::EXPORT_NAMES.len(),
        EXPECTED_TOTAL_EXPORTS
    );
}

#[test]
fn union_has_109_unique_export_names_with_namespace_prefixes() {
    let names = all_contract_exports();
    assert_eq!(names.len(), EXPECTED_TOTAL_EXPORTS);
    let unique: BTreeSet<&str> = names.iter().copied().collect();
    assert_eq!(
        unique.len(),
        EXPECTED_TOTAL_EXPORTS,
        "duplicate export name in contract"
    );
    assert_eq!(
        CORE_EXPORT_NAMES,
        ["air_core_abi_version", "air_core_capabilities"]
    );
    for name in layout::EXPORT_NAMES {
        assert!(name.starts_with("air_layout_"), "layout export {name} prefix");
    }
    for name in style::EXPORT_NAMES {
        assert!(name.starts_with("air_style_"), "style export {name} prefix");
    }
    for name in render_plan::EXPORT_NAMES {
        assert!(
            name.starts_with("air_render_"),
            "render export {name} prefix"
        );
    }
    for name in font::EXPORT_NAMES {
        assert!(name.starts_with("fs_"), "font export {name} prefix");
    }
}

#[test]
fn abi_md_documents_every_contract_export() {
    for name in all_contract_exports() {
        let call = format!("{name}(");
        assert!(
            ABI_MD.contains(&call),
            "ABI.md must document `{name}` with its signature"
        );
    }
    assert!(
        ABI_MD.contains("109"),
        "ABI.md must state the 109-function union count"
    );
    for bit in ["0x01", "0x02", "0x04", "0x08"] {
        assert!(ABI_MD.contains(bit), "ABI.md must document capability bit {bit}");
    }
    for symbol in ["`memory`", "`__data_end`", "`__heap_base`"] {
        assert!(
            ABI_MD.contains(symbol),
            "ABI.md must document linker export {symbol}"
        );
    }
}

#[test]
fn abi_md_mentions_only_known_export_identifiers() {
    let known: BTreeSet<&str> = all_contract_exports().into_iter().collect();
    let prefixes = ["air_core_", "air_layout_", "air_style_", "air_render_", "fs_"];
    for token in ABI_MD.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if token.is_empty() {
            continue;
        }
        for prefix in prefixes {
            if token.starts_with(prefix) && token.len() > prefix.len() {
                assert!(
                    known.contains(token),
                    "ABI.md mentions export-like identifier `{token}` outside the 109-function contract"
                );
                break;
            }
        }
    }
}

#[test]
fn readme_links_contract_and_build_entry_points() {
    for needle in [
        "ABI.md",
        "scripts/build-wasm.mjs",
        "scripts/verify-wasm.mjs",
        "air_core_abi_version",
        "air_core_capabilities",
    ] {
        assert!(
            README_MD.contains(needle),
            "README.md must mention {needle}"
        );
    }
}
