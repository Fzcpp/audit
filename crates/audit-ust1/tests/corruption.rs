mod common;

use audit_ust1::*;
use common::*;

#[test]
fn every_single_byte_flip_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    assert!(bytes.len() > 256);
    for i in 0..bytes.len() {
        let mut bad = bytes.clone();
        bad[i] ^= 0x01;
        assert!(
            decode(&bad).is_err(),
            "single-byte flip at byte {i} unexpectedly decoded"
        );
        assert!(decode_clearable(&bad).is_err());
    }
}

#[test]
fn header_word_corruption_with_repaired_checksum_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    for word in 0..16usize {
        if word == 6 || word == 14 {
            // word 6 is free styleCount metadata; word 14 is the checksum.
            continue;
        }
        for mutant in [0u32, u32::MAX] {
            let orig = get_word(&bytes, word);
            if mutant == orig {
                continue;
            }
            let bad = mutated_with_checksum(&bytes, |b| set_word(b, word, mutant));
            assert!(
                decode(&bad).is_err(),
                "header word {word} mutation {mutant:#x} unexpectedly decoded"
            );
        }
    }
}

#[test]
fn directory_field_corruption_with_repaired_checksum_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    for table in 0..12usize {
        for field in 0..6usize {
            let index = dir_base(table) + field;
            let orig = get_word(&bytes, index);
            let mutant = match field {
                0 => orig + 1,
                1 => 2,
                2 => 0xffff,
                3 => 1,
                4 => orig + 1000,
                5 => orig + 1,
                _ => unreachable!(),
            };
            let bad = mutated_with_checksum(&bytes, |b| set_word(b, index, mutant));
            assert!(
                decode(&bad).is_err(),
                "directory table {table} field {field} mutation {mutant:#x} unexpectedly decoded"
            );
        }
    }
}

#[test]
fn row_and_pool_word_corruption_without_checksum_repair_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    let words = bytes.len() / 4;
    // Every whole word xor-flip must be caught by the checksum.
    for word in 0..words {
        let mut bad = bytes.clone();
        let value = get_word(&bytes, word) ^ 0x0101_0101;
        set_word(&mut bad, word, value);
        match decode(&bad) {
            Err(Ust1Error::ChecksumMismatch { .. }) => {}
            Err(Ust1Error::BadMagic(_))
            | Err(Ust1Error::UnsupportedVersion(_))
            | Err(Ust1Error::UnsupportedSchemaRev(_))
            | Err(Ust1Error::UnsupportedStyleSchemaRev(_))
            | Err(Ust1Error::UnknownFlags(_))
            | Err(Ust1Error::ReservedWordNonZero { .. })
            | Err(Ust1Error::StringPoolFlagMismatch)
            | Err(Ust1Error::WordCountOverflow { .. })
            | Err(Ust1Error::TotalWordsMismatch { .. }) => {}
            other => panic!("word {word} corruption unexpectedly gave {other:?}"),
        }
    }
}

#[test]
fn truncation_at_every_byte_prefix_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    for len in 0..bytes.len() {
        assert!(
            decode(&bytes[..len]).is_err(),
            "prefix of {len} bytes unexpectedly decoded"
        );
    }
    assert_eq!(
        decode(&bytes),
        Ok(canonicalize(&sample_document()).unwrap())
    );
}

#[test]
fn corrupted_row_payload_with_repaired_checksum_is_rejected() {
    let bytes = encode_canonical(&sample_document()).unwrap();
    // Mutate row payload words in the middle of each table to impossible enum
    // or non-finite values; repaired checksum must not hide the corruption.
    let gradients_offset = get_word(&bytes, dir_base(0) + 5) as usize;
    let bad = mutated_with_checksum(&bytes, |b| set_word(b, gradients_offset, 0));
    assert!(decode(&bad).is_err());

    // Truncate exactly at table boundary and repair totalWords/checksum: rows
    // no longer fit -> rejected.
    let trunc = mutated_with_checksum(&bytes[..88 * 4], |b| set_word(b, 5, 88));
    assert!(decode(&trunc).is_err());
}
