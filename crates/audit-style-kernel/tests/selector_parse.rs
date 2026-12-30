//! M392 VNODE-1a selector parser slice tests: style dialect
//! (`src/air-style/selector.mjs` oracle) and query dialect
//! (`src/air-vnode/query.mjs` oracle) AST / specificity / error parity,
//! CSP1 program determinism, and (with `--features selector-parse`) the
//! `air_style_selector_*` raw ABI contract.

use audit_style_kernel::selector_parse::{
    encode_query_program, encode_style_program, normalize_pseudo_element_str, parse_query_attr_selector,
    parse_query_compound, parse_query_complex_selector, parse_query_nth, parse_query_selector_group,
    parse_style_selector_list, parse_to_program, AttrOp, ParseError, QueryPseudoKind,
    StylePseudoKind, StyleSimple, CSP1_MAGIC, DIALECT_QUERY, DIALECT_STYLE, ERR_ATTRIBUTE, ERR_EMPTY,
    ERR_ESCAPE, ERR_LIMIT, ERR_NTH, ERR_SYNTAX, ERR_UNTERMINATED, ERR_UNSUPPORTED_PSEUDO, NO_POSITION,
};

fn u(v: &[u16]) -> String {
    String::from_utf16_lossy(v)
}

fn style_spec(selector: &str) -> [u32; 3] {
    parse_style_selector_list(selector).expect(selector).spec
}

fn assert_err(err: &ParseError, code: u32, message: &str, position: u32) {
    assert_eq!(err.code, code, "code for {:?}", err.message_string());
    assert_eq!(err.message_string(), message);
    assert_eq!(err.position, position, "position for {message}");
}

// ---------------------------------------------------------------------------
// Style dialect
// ---------------------------------------------------------------------------

#[test]
fn style_parses_type_universal_id_class_attr_combinator_ast() {
    let list = parse_style_selector_list("div#app.card[data-x=\"1\" i] > span, *[hidden] + p").unwrap();
    assert_eq!(list.selectors.len(), 2);
    assert_eq!(u(&list.text), "div#app.card[data-x=\"1\" i] > span, *[hidden] + p");
    let first = &list.selectors[0];
    assert_eq!(first.parts.len(), 2);
    assert_eq!(first.combinators, vec![1u8]);
    let kinds: Vec<&str> = first.parts[0]
        .simples
        .iter()
        .map(|simple| match simple {
            StyleSimple::Type { .. } => "type",
            StyleSimple::Universal { .. } => "universal",
            StyleSimple::Id { .. } => "id",
            StyleSimple::Class { .. } => "class",
            StyleSimple::Attr { .. } => "attr",
            StyleSimple::Pseudo(_) => "pseudo",
        })
        .collect();
    assert_eq!(kinds, vec!["type", "id", "class", "attr"]);
    match &first.parts[0].simples[0] {
        StyleSimple::Type { name, spec } => {
            assert_eq!(u(name), "DIV");
            assert_eq!(*spec, [0, 0, 1]);
        }
        other => panic!("unexpected {other:?}"),
    }
    match &first.parts[0].simples[1] {
        StyleSimple::Id { name, spec } => {
            assert_eq!(u(name), "app");
            assert_eq!(*spec, [1, 0, 0]);
        }
        other => panic!("unexpected {other:?}"),
    }
    match &first.parts[0].simples[3] {
        StyleSimple::Attr {
            name,
            op,
            value,
            case_insensitive,
            spec,
        } => {
            assert_eq!(u(name), "data-x");
            assert_eq!(*op, AttrOp::Equals);
            assert_eq!(u(value.as_ref().unwrap()), "1");
            assert!(case_insensitive);
            assert_eq!(*spec, [0, 1, 0]);
        }
        other => panic!("unexpected {other:?}"),
    }
    let second = &list.selectors[1];
    assert_eq!(second.combinators, vec![2u8]);
    assert!(matches!(second.parts[0].simples[0], StyleSimple::Universal { spec: [0, 0, 0] }));
    match &second.parts[0].simples[1] {
        StyleSimple::Attr { op, value, .. } => {
            assert_eq!(*op, AttrOp::None);
            assert!(value.is_none());
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn style_attribute_operators_and_case_flag() {
    let list = parse_style_selector_list("[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]").unwrap();
    let simples = &list.selectors[0].parts[0].simples;
    let ops: Vec<AttrOp> = simples
        .iter()
        .map(|simple| match simple {
            StyleSimple::Attr { op, .. } => *op,
            other => panic!("unexpected {other:?}"),
        })
        .collect();
    assert_eq!(
        ops,
        vec![
            AttrOp::None,
            AttrOp::Equals,
            AttrOp::Includes,
            AttrOp::Prefix,
            AttrOp::Suffix,
            AttrOp::Substring,
            AttrOp::Equals,
        ]
    );
    let ci = parse_style_selector_list("[g=Q I]").unwrap();
    match &ci.selectors[0].parts[0].simples[0] {
        StyleSimple::Attr {
            case_insensitive,
            value,
            ..
        } => {
            assert!(case_insensitive);
            assert_eq!(u(value.as_ref().unwrap()), "Q");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn style_specificity_matches_selector_mjs() {
    assert_eq!(style_spec("div"), [0, 0, 1]);
    assert_eq!(style_spec("*"), [0, 0, 0]);
    assert_eq!(style_spec(".a.b[data-x]:hover"), [0, 4, 0]);
    assert_eq!(style_spec("#id .a div"), [1, 1, 1]);
    assert_eq!(style_spec("div, .a.b, #x"), [1, 0, 0]);
    assert_eq!(style_spec(":nth-child(2n+1)"), [0, 1, 0]);
    assert_eq!(style_spec(":not(.a, #b)"), [1, 0, 0]);
    assert_eq!(style_spec("div:not(.a):first-child"), [0, 2, 1]);
    assert_eq!(style_spec(":where(#x .a div)"), [0, 0, 0]);
    assert_eq!(style_spec("div:where(.a, #b) span"), [0, 0, 2]);
    assert_eq!(style_spec(":where(.a):is(.b)"), [0, 1, 0]);
    assert_eq!(style_spec(":is(:where(#x))"), [0, 0, 0]);
    assert_eq!(style_spec(":not(:where(#x, .y))"), [0, 0, 0]);
    assert_eq!(style_spec(":is(div, #x .a)"), [1, 1, 0]);
    assert_eq!(style_spec("div:is(.a, #b)"), [1, 0, 1]);
    assert_eq!(style_spec(":is(.a > .b)"), [0, 2, 0]);
    assert_eq!(style_spec("div:not(.a > .b)"), [0, 2, 1]);
    assert_eq!(style_spec(":has(> img)"), [0, 0, 1]);
    assert_eq!(style_spec("div:has(> .a, #b span)"), [1, 0, 2]);
    assert_eq!(style_spec("div:has(> img, span)"), [0, 0, 2]);
    assert_eq!(style_spec(":has(+ .b)"), [0, 1, 0]);
    assert_eq!(style_spec(":has(~ .b .c)"), [0, 2, 0]);
    assert_eq!(style_spec(":nth-child(2 of .item, #x)"), [1, 1, 0]);
    assert_eq!(style_spec("div:before"), [0, 0, 2]);
    assert_eq!(style_spec("div::first-line"), [0, 0, 2]);
    assert_eq!(style_spec("div:hover::before"), [0, 1, 2]);
    assert_eq!(style_spec("button.card::before:hover"), [0, 2, 2]);
    assert_eq!(style_spec("*::-webkit-scrollbar-thumb:hover"), [0, 1, 1]);
    assert_eq!(style_spec("::-webkit-scrollbar-thumb:hover:active"), [0, 2, 1]);
    assert_eq!(style_spec("input::-webkit-slider-thumb:hover"), [0, 1, 2]);
    assert_eq!(style_spec("div.a::-webkit-scrollbar-thumb:focus-visible"), [0, 2, 2]);
    assert_eq!(style_spec("::-webkit-scrollbar-thumb:hover, ::-webkit-slider-thumb"), [0, 1, 1]);
}

#[test]
fn style_pseudo_elements_and_namespaces() {
    let legacy = parse_style_selector_list("p:before, p:after, div::placeholder, span::part(label)").unwrap();
    let pes: Vec<Option<String>> = legacy
        .selectors
        .iter()
        .map(|c| c.pseudo_element.as_ref().map(|v| u(v)))
        .collect();
    assert_eq!(
        pes,
        vec![
            Some("::before".to_string()),
            Some("::after".to_string()),
            Some("::placeholder".to_string()),
            Some("::part(label)".to_string()),
        ]
    );
    let vendor =
        parse_style_selector_list("input::-webkit-input-placeholder, input::-moz-placeholder").unwrap();
    assert_eq!(
        vendor.selectors[0].pseudo_element.as_ref().map(|v| u(v)),
        Some("::-webkit-input-placeholder".to_string())
    );
    let ns = parse_style_selector_list("*|div, |div, ns|div, *|div.x, *|.x, |.x, ns|.x").unwrap();
    assert_eq!(ns.selectors.len(), 7);
    for (i, sel) in ns.selectors.iter().enumerate() {
        let is_type = matches!(sel.parts[0].simples[0], StyleSimple::Type { .. });
        let is_class = matches!(sel.parts[0].simples[0], StyleSimple::Class { .. });
        assert!(if i < 4 { is_type } else { is_class }, "sel {i}");
    }
    for sel in ["*|*", "|*", "ns|*"] {
        assert_eq!(style_spec(sel), [0, 0, 0], "{sel}");
    }
    assert_eq!(style_spec("*|div"), [0, 0, 1]);
    assert_eq!(style_spec("|div"), [0, 0, 1]);
    assert_eq!(style_spec("ns|div"), [0, 0, 1]);
}

#[test]
fn style_hex_escapes_in_identifiers_and_attribute_values() {
    let list = parse_style_selector_list(".\\31 23").unwrap();
    match &list.selectors[0].parts[0].simples[0] {
        StyleSimple::Class { name, .. } => assert_eq!(u(name), "123"),
        other => panic!("unexpected {other:?}"),
    }
    let list = parse_style_selector_list(".a\\:b").unwrap();
    match &list.selectors[0].parts[0].simples[0] {
        StyleSimple::Class { name, .. } => assert_eq!(u(name), "a:b"),
        other => panic!("unexpected {other:?}"),
    }
    let list = parse_style_selector_list("[title=\"\\31 2\"]").unwrap();
    match &list.selectors[0].parts[0].simples[0] {
        StyleSimple::Attr { value, .. } => assert_eq!(u(value.as_ref().unwrap()), "12"),
        other => panic!("unexpected {other:?}"),
    }
    // style escape maps surrogates to U+FFFD
    let list = parse_style_selector_list(".\\d800").unwrap();
    match &list.selectors[0].parts[0].simples[0] {
        StyleSimple::Class { name, .. } => assert_eq!(*name, vec![0xfffd]),
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn style_has_relatives_and_nth_ast() {
    let list = parse_style_selector_list("div:has(> img, + .b, ~ .c .d, span)").unwrap();
    match &list.selectors[0].parts[0].simples[1] {
        StyleSimple::Pseudo(p) => {
            assert_eq!(u(&p.name), "has");
            match &p.kind {
                StylePseudoKind::Has(rels) => {
                    let anchors: Vec<u8> = rels.iter().map(|r| r.anchor).collect();
                    assert_eq!(anchors, vec![1, 2, 3, 0]);
                    assert_eq!(rels[3].selector.parts.len(), 1);
                    assert_eq!(rels[2].selector.parts.len(), 2);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        other => panic!("unexpected {other:?}"),
    }
    let list = parse_style_selector_list(":nth-child(2n+1 of .item, #x)").unwrap();
    match &list.selectors[0].parts[0].simples[0] {
        StyleSimple::Pseudo(p) => {
            assert_eq!(u(&p.name), "nth-child");
            assert_eq!(p.spec, [1, 1, 0]);
            match &p.kind {
                StylePseudoKind::Nth { a, b, arg, of } => {
                    assert_eq!(*a, 2.0);
                    assert_eq!(*b, 1.0);
                    assert_eq!(u(arg), "2n+1 of .item, #x");
                    assert_eq!(of.as_ref().unwrap().len(), 2);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        other => panic!("unexpected {other:?}"),
    }
    let odd = parse_style_selector_list(":nth-child(odd)").unwrap();
    match &odd.selectors[0].parts[0].simples[0] {
        StyleSimple::Pseudo(p) => match &p.kind {
            StylePseudoKind::Nth { a, b, of, .. } => {
                assert_eq!((*a, *b), (2.0, 1.0));
                assert!(of.is_none());
            }
            other => panic!("unexpected {other:?}"),
        },
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn style_error_messages_and_positions_match_selector_mjs() {
    let cases: &[(&str, u32, &str, u32)] = &[
        ("", ERR_EMPTY, "Empty selector list", 0),
        ("   ", ERR_EMPTY, "Empty selector list", 0),
        ("div >", ERR_SYNTAX, "Dangling combinator '>'", 5),
        ("> div", ERR_SYNTAX, "Expected a simple selector", 0),
        ("div,,p", ERR_SYNTAX, "Expected a simple selector", 4),
        (",div", ERR_SYNTAX, "Expected a simple selector", 0),
        ("div,", ERR_EMPTY, "Expected a selector after comma", 4),
        ("..a", ERR_SYNTAX, "Expected identifier at position 1", 1),
        ("#", ERR_SYNTAX, "Expected identifier", 1),
        (".", ERR_SYNTAX, "Expected identifier", 1),
        ("[", ERR_SYNTAX, "Expected identifier", 1),
        ("[]", ERR_SYNTAX, "Expected identifier at position 1", 1),
        ("[a", ERR_ATTRIBUTE, "Invalid attribute operator at position 2", 2),
        ("[a=", ERR_ATTRIBUTE, "Expected attribute value", 3),
        ("[a==b]", ERR_ATTRIBUTE, "Invalid attribute value character '='", 3),
        ("[a=\"b]", ERR_ATTRIBUTE, "Unterminated attribute string", 6),
        (":not(", ERR_UNTERMINATED, "Unterminated pseudo-class parentheses", 5),
        (":not()", ERR_EMPTY, ":not() requires a selector", 6),
        (":not(.a,)", ERR_EMPTY, "Expected a selector after comma", 3),
        (":nth-child()", ERR_NTH, "Empty :nth-child() argument", 12),
        (":nth-child(abc)", ERR_NTH, "Invalid :nth-child() argument 'abc'", 15),
        (":nth-child(2n+)", ERR_NTH, "Invalid :nth-child() argument '2n+'", 15),
        (
            ":nth-child(1 of)",
            ERR_NTH,
            "':nth-child() 'of' requires a selector",
            16,
        ),
        ("::", ERR_SYNTAX, "Expected identifier", 2),
        (":::before", ERR_SYNTAX, "Expected identifier at position 2", 2),
        (
            "::before..",
            ERR_SYNTAX,
            "Unexpected content after pseudo-element '::before'",
            8,
        ),
        (
            "*::-webkit-scrollbar-thumb:hover > div",
            ERR_SYNTAX,
            "Pseudo-element '::-webkit-scrollbar-thumb' must be last in selector",
            33,
        ),
        ("\\", ERR_ESCAPE, "Dangling escape", 0),
        ("a\\", ERR_ESCAPE, "Dangling escape", 1),
        (":unknown", ERR_UNSUPPORTED_PSEUDO, "Unsupported pseudo-class ':unknown'", 8),
        (":has()", ERR_EMPTY, ":has() requires a selector", 6),
        (":where(", ERR_UNTERMINATED, "Unterminated pseudo-class parentheses", 7),
        ("\u{0000}div", ERR_SYNTAX, "Unexpected character '\u{0000}'", 0),
        ("a\u{0000}b", ERR_SYNTAX, "Unexpected character '\u{0000}'", 1),
        ("ns|", ERR_SYNTAX, "Namespace separator \"|\" must be followed by a type or universal selector", 3),
        ("|", ERR_SYNTAX, "Namespace separator \"|\" must be followed by a type or universal selector", 1),
        ("*| > div", ERR_SYNTAX, "Namespace separator \"|\" must be followed by a type or universal selector", 2),
        (
            "button::before .x",
            ERR_SYNTAX,
            "Pseudo-element '::before' must be last in selector",
            15,
        ),
        (
            "div::before.foo",
            ERR_SYNTAX,
            "Unexpected content after pseudo-element '::before'",
            11,
        ),
        (
            "div::before:not(.a)",
            ERR_SYNTAX,
            "Only user-action pseudo-classes may follow pseudo-element '::before'",
            11,
        ),
        (
            ":nth-child(2n of .a of .b)",
            ERR_NTH,
            "Invalid :nth-child() argument '2n of .a of .b'",
            26,
        ),
        (
            ":is(.a,)",
            ERR_EMPTY,
            "Expected a selector after comma",
            3,
        ),
        (
            ":has(>)",
            ERR_SYNTAX,
            ":has() requires a selector after combinator",
            u32::MAX,
        ),
        (
            ":has(.a,)",
            ERR_EMPTY,
            "Empty selector inside :has()",
            u32::MAX,
        ),
        (
            "div::before()",
            ERR_SYNTAX,
            "Invalid pseudo-element name",
            13,
        ),
    ];
    for (selector, code, message, position) in cases {
        let err = parse_style_selector_list(selector).expect_err(selector);
        assert_err(&err, *code, message, *position);
    }
    // selectors nested errors carry the inner text as `.selector`
    let err = parse_style_selector_list(":not(.a,)").unwrap_err();
    assert_eq!(err.selector_string().as_deref(), Some(".a,"));
    // `:nth-child('9'.repeat(400))` is not a safe integer
    let huge = format!(":nth-child({})", "9".repeat(400));
    let err = parse_style_selector_list(&huge).unwrap_err();
    assert_eq!(err.code, ERR_NTH);
    assert!(err.message_string().starts_with("Invalid :nth-child() argument '"));
}

#[test]
fn style_depth_and_chain_limits_fail_closed() {
    let deep = format!("{}div{}", ":not(".repeat(80), ")".repeat(80));
    let err = parse_style_selector_list(&deep).unwrap_err();
    assert_eq!(err.code, ERR_LIMIT);
    assert_eq!(err.message_string(), "Selector nesting too deep");
    let chain = format!("{}div", "div > ".repeat(300));
    let err = parse_style_selector_list(&chain).unwrap_err();
    assert_eq!(err.code, ERR_LIMIT);
    assert_eq!(err.message_string(), "Too many compound selectors in chain");
    // 256 parts are still accepted (parts.length >= MAX_COMPLEX_PARTS fails
    // when a 257th part is appended).
    let ok = format!("{}div", "div > ".repeat(254));
    assert!(parse_style_selector_list(&ok).is_ok());
    let too_long = format!("{}div", "div > ".repeat(256));
    assert_eq!(parse_style_selector_list(&too_long).unwrap_err().code, ERR_LIMIT);
}

// ---------------------------------------------------------------------------
// Query dialect
// ---------------------------------------------------------------------------

#[test]
fn query_parses_group_complex_compound() {
    let group = parse_query_selector_group("div#app.card[data-x=\"1\" i] > span, *[hidden] + p").unwrap();
    assert_eq!(group.len(), 2);
    let first = &group[0];
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].combinator, 0);
    assert_eq!(first[1].combinator, 2);
    let c0 = &first[0].compound;
    assert_eq!(c0.tag.as_ref().map(|v| u(v)), Some("DIV".to_string()));
    assert_eq!(c0.id.as_ref().map(|v| u(v)), Some("app".to_string()));
    assert_eq!(c0.classes.iter().map(|v| u(v)).collect::<Vec<_>>(), vec!["card"]);
    assert_eq!(c0.attrs.len(), 1);
    assert_eq!(u(&c0.attrs[0].name), "data-x");
    assert_eq!(c0.attrs[0].op, AttrOp::Equals);
    assert_eq!(u(c0.attrs[0].value.as_ref().unwrap()), "1");
    assert!(c0.attrs[0].case_insensitive);
    let c1 = &first[1].compound;
    assert_eq!(c1.tag.as_ref().map(|v| u(v)), Some("SPAN".to_string()));
    let second = &group[1];
    assert_eq!(second[0].combinator, 0);
    assert_eq!(second[0].compound.tag.as_ref().map(|v| u(v)), Some("*".to_string()));
    assert_eq!(second[1].combinator, 3);
    assert_eq!(second[0].compound.attrs[0].op, AttrOp::None);
    assert!(second[0].compound.attrs[0].value.is_none());
    assert_eq!(second[1].compound.tag.as_ref().map(|v| u(v)), Some("P".to_string()));
}

#[test]
fn query_pseudos_and_relative_lists() {
    let group = parse_query_selector_group(
        "div:is(.a, #b):where(.x > .y):not(.y):matches(span):has(> .a, + .b):nth-child(2n+1 of .item, #x):lang(en):dir(rtl):first-child:hover:scope::before:bogus(x)",
    )
    .unwrap();
    let pseudos = &group[0][0].compound.pseudos;
    assert_eq!(pseudos.len(), 11);
    assert_eq!(u(&pseudos[0].name), "is");
    match &pseudos[0].kind {
        QueryPseudoKind::Groups(groups) => {
            assert_eq!(groups.len(), 2);
            assert_eq!(groups[0].len(), 1);
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(u(&pseudos[1].name), "where");
    assert_eq!(u(&pseudos[2].name), "not");
    assert_eq!(u(&pseudos[3].name), "matches");
    assert_eq!(u(&pseudos[4].name), "has");
    match &pseudos[4].kind {
        QueryPseudoKind::Has(rels) => {
            assert_eq!(rels.len(), 2);
            assert_eq!(rels[0].combinator, 2); // '>'
            assert_eq!(rels[1].combinator, 3); // '+'
            assert_eq!(rels[0].parts[0].combinator, 0);
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(u(&pseudos[5].name), "nth-child");
    match &pseudos[5].kind {
        QueryPseudoKind::NthOf { a, b, of_groups } => {
            assert_eq!((*a, *b), (2.0, 1.0));
            assert_eq!(of_groups.len(), 2);
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(u(&pseudos[6].name), "lang");
    match &pseudos[6].kind {
        QueryPseudoKind::Arg(arg) => assert_eq!(u(arg), "en"),
        other => panic!("unexpected {other:?}"),
    }
    match &pseudos[7].kind {
        QueryPseudoKind::Arg(arg) => assert_eq!(u(arg), "rtl"),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(u(&pseudos[8].name), "first-child");
    assert_eq!(u(&pseudos[9].name), "hover");
    assert_eq!(u(&pseudos[10].name), "scope");
    assert!(group[0][0].compound.unsupported);
    // `::before` and `:bogus(x)` set unsupported without pushing a pseudo
}

#[test]
fn query_pseudo_elements_and_unknown_pseudos_are_unsupported_not_errors() {
    let group = parse_query_selector_group("div::before").unwrap();
    assert!(group[0][0].compound.unsupported);
    assert!(group[0][0].compound.pseudos.is_empty());
    let group = parse_query_selector_group("div::part(label)").unwrap();
    assert!(group[0][0].compound.unsupported);
    let group = parse_query_selector_group("div:unknown:unknown2(1)").unwrap();
    assert!(group[0][0].compound.unsupported);
    assert!(group[0][0].compound.pseudos.is_empty());
    // unsupported pseudo on its own still produces an empty compound match
    let group = parse_query_selector_group(":visited:link:any-link:local-link:target").unwrap();
    assert_eq!(group[0][0].compound.pseudos.len(), 5);
    assert!(!group[0][0].compound.unsupported);
}

#[test]
fn query_nth_forms_and_numbers() {
    assert_eq!(parse_query_nth("odd", "x").unwrap(), (2.0, 1.0));
    assert_eq!(parse_query_nth("even", "x").unwrap(), (2.0, 0.0));
    assert_eq!(parse_query_nth(" 3 ", "x").unwrap(), (0.0, 3.0));
    assert_eq!(parse_query_nth("-n+3", "x").unwrap(), (-1.0, 3.0));
    assert_eq!(parse_query_nth("+2n-1", "x").unwrap(), (2.0, -1.0));
    assert_eq!(parse_query_nth("n", "x").unwrap(), (1.0, 0.0));
    let (_, b) = parse_query_nth("-0", "x").unwrap();
    assert!(b == 0.0 && b.is_sign_negative());
    let huge = "9".repeat(400);
    let (a, b) = parse_query_nth(&huge, "x").unwrap();
    assert_eq!(a, 0.0);
    assert!(b.is_infinite());
    let err = parse_query_nth("", "sel").unwrap_err();
    assert_eq!(err.code, ERR_NTH);
    assert_eq!(err.message_string(), "empty :nth-child() argument");
    let err = parse_query_nth("foo", "sel").unwrap_err();
    assert_eq!(err.message_string(), "invalid :nth-child() argument \"foo\"");
}

#[test]
fn query_attr_selector_parses_operators_quotes_and_flags() {
    let attr = parse_query_attr_selector("data-x = \"a b\" i", "sel").unwrap();
    assert_eq!(u(&attr.name), "data-x");
    assert_eq!(attr.op, AttrOp::Equals);
    assert_eq!(u(attr.value.as_ref().unwrap()), "a b");
    assert!(attr.case_insensitive);
    let attr = parse_query_attr_selector("a~=b s", "sel").unwrap();
    assert_eq!(attr.op, AttrOp::Includes);
    assert!(!attr.case_insensitive);
    let attr = parse_query_attr_selector("a", "sel").unwrap();
    assert_eq!(attr.op, AttrOp::None);
    assert!(attr.value.is_none());
    // query attribute names keep case (no lowercasing)
    let attr = parse_query_attr_selector("Data-X", "sel").unwrap();
    assert_eq!(u(&attr.name), "Data-X");
    let err = parse_query_attr_selector("a=", "sel").unwrap_err();
    assert_eq!(err.message_string(), "malformed attribute selector [a=]");
    assert_eq!(err.selector_string().as_deref(), Some("sel"));
    let err = parse_query_attr_selector("a=\"b", "sel").unwrap_err();
    assert_eq!(err.message_string(), "unterminated string in attribute selector [a=\"b]");
    let err = parse_query_attr_selector("a=b c", "sel").unwrap_err();
    assert_eq!(err.message_string(), "malformed attribute selector [a=b c]");
}

#[test]
fn query_compound_and_complex_helpers() {
    let compound = parse_query_compound("div.a.b#x[y=1]:hover", "sel").unwrap();
    assert_eq!(compound.tag.as_ref().map(|v| u(v)), Some("DIV".to_string()));
    assert_eq!(compound.classes.len(), 2);
    assert_eq!(compound.id.as_ref().map(|v| u(v)), Some("x".to_string()));
    assert_eq!(compound.attrs.len(), 1);
    assert_eq!(compound.pseudos.len(), 1);
    let complex = parse_query_complex_selector("div > span + em", "sel").unwrap();
    let combs: Vec<u8> = complex.iter().map(|p| p.combinator).collect();
    assert_eq!(combs, vec![0, 2, 3]);
    // query dialect escapes: lone surrogate escapes are preserved verbatim
    let compound = parse_query_compound(".\\d800", "sel").unwrap();
    assert_eq!(compound.classes[0], vec![0xd800]);
    // query tag regex is ASCII-only: non-ASCII after a tag is a syntax error
    let err = parse_query_compound("divé", "sel").unwrap_err();
    assert!(err.message_string().starts_with("unsupported selector syntax at \"é\""));
}

#[test]
fn query_error_messages_match_query_mjs() {
    let cases: &[(&str, u32, &str)] = &[
        ("", ERR_EMPTY, "selector must not be empty"),
        ("div,", ERR_EMPTY, "empty selector in list"),
        (",div", ERR_EMPTY, "empty selector in list"),
        (">>", ERR_SYNTAX, "selector must not start with combinator \">\""),
        ("div >", ERR_SYNTAX, "selector \"div >\" ends with a combinator"),
        ("div>>span", ERR_SYNTAX, "duplicate combinator in \"div>>span\""),
        ("[data-n", ERR_UNTERMINATED, "unterminated \"[\" in selector"),
        ("div:is(", ERR_UNTERMINATED, "unterminated \"(\" in selector"),
        ("div:is()", ERR_EMPTY, ":is() requires a selector argument"),
        ("div:is(.x,)", ERR_EMPTY, ":is() has an empty selector in its list"),
        ("div:where(>)", ERR_SYNTAX, "selector must not start with combinator \">\""),
        ("div:not()", ERR_EMPTY, ":not() requires a selector argument"),
        ("div:has()", ERR_EMPTY, ":has() requires a selector argument"),
        (
            "div:has(>)",
            ERR_SYNTAX,
            ":has() relative selector must not end with a combinator",
        ),
        ("div:has(span,)", ERR_EMPTY, ":has() has an empty selector in its list"),
        (
            ":nth-child(1 of)",
            ERR_EMPTY,
            ":nth-child() of clause has an empty selector",
        ),
        (":nth-child(of p)", ERR_NTH, "empty :nth-child() argument"),
        (
            ":nth-child(1 of p of span)",
            ERR_NTH,
            "invalid :nth-child() argument \"1 of p of span\"",
        ),
        (":nth-child(foo)", ERR_NTH, "invalid :nth-child() argument \"foo\""),
        (":nth-child()", ERR_EMPTY, ":nth-child() requires an argument"),
        ("a[href=]", ERR_ATTRIBUTE, "malformed attribute selector [href=]"),
        (":lang()", ERR_EMPTY, ":lang() requires an argument"),
        (":dir(auto)", ERR_SYNTAX, ":dir() argument must be ltr or rtl in \":dir(auto)\""),
        (":dir()", ERR_EMPTY, ":dir() requires an argument"),
        (":link(x)", ERR_SYNTAX, ":link takes no argument"),
        ("div:first-child()", ERR_SYNTAX, ":first-child takes no argument"),
        ("# ", ERR_SYNTAX, "invalid id selector in \"#\""),
        (". ", ERR_SYNTAX, "invalid class selector in \".\""),
        ("div::", ERR_SYNTAX, "invalid pseudo-element in \"div::\""),
        ("div:", ERR_SYNTAX, "invalid pseudo-class in \"div:\""),
        ("div!", ERR_SYNTAX, "unsupported selector syntax at \"!\" in \"div!\""),
    ];
    for (selector, code, message) in cases {
        let err = parse_query_selector_group(selector).expect_err(selector);
        assert_eq!(err.code, *code, "{selector}: {}", err.message_string());
        assert_eq!(err.message_string(), *message, "{selector}");
        assert_eq!(err.position, NO_POSITION, "{selector}");
    }
}

// ---------------------------------------------------------------------------
// CSP1 program determinism / framing
// ---------------------------------------------------------------------------

#[test]
fn csp1_programs_are_deterministic_and_self_identifying() {
    let style = parse_style_selector_list("div.card > span").unwrap();
    let a = encode_style_program(&style);
    let b = encode_style_program(&parse_style_selector_list("div.card > span").unwrap());
    assert_eq!(a, b);
    assert_eq!(&a[..4], &CSP1_MAGIC);
    assert_eq!(u32::from_le_bytes([a[4], a[5], a[6], a[7]]), 1);
    assert_eq!(u32::from_le_bytes([a[8], a[9], a[10], a[11]]), DIALECT_STYLE);
    assert_eq!(u32::from_le_bytes([a[12], a[13], a[14], a[15]]), 0);
    assert_eq!(u32::from_le_bytes([a[16], a[17], a[18], a[19]]), 1);

    let group = parse_query_selector_group("div.card > span").unwrap();
    let q = encode_query_program(&group);
    assert_eq!(&q[..4], &CSP1_MAGIC);
    assert_eq!(u32::from_le_bytes([q[8], q[9], q[10], q[11]]), DIALECT_QUERY);
    assert_ne!(a, q);

    // parse_to_program accepts UTF-8 and rejects invalid bytes / dialect
    assert_eq!(parse_to_program(b"div.card > span", DIALECT_STYLE).unwrap(), a);
    assert_eq!(parse_to_program(b"div.card > span", DIALECT_QUERY).unwrap(), q);
    let err = parse_to_program(&[0xff], DIALECT_STYLE).unwrap_err();
    assert_eq!(err.code, 9);
    assert_eq!(err.message_string(), "selector input is not valid UTF-8");
    let err = parse_to_program(b"div", 2).unwrap_err();
    assert_eq!(err.code, 9);
    assert_eq!(err.message_string(), "unknown selector dialect");
}

#[test]
fn normalize_pseudo_element_exposed_matches_js_cases() {
    assert_eq!(normalize_pseudo_element_str("::BEFORE"), Some("::before".to_string()));
    assert_eq!(normalize_pseudo_element_str(":before"), Some("::before".to_string()));
    assert_eq!(normalize_pseudo_element_str("::before( x )"), Some("::before(x)".to_string()));
    assert_eq!(normalize_pseudo_element_str("::part(foo)"), Some("::part(foo)".to_string()));
    assert_eq!(normalize_pseudo_element_str("::before()"), None);
    assert_eq!(normalize_pseudo_element_str("::part()"), None);
    assert_eq!(normalize_pseudo_element_str(":before()"), None);
}

// ---------------------------------------------------------------------------
// Raw ABI (default-off `selector-parse` feature)
// ---------------------------------------------------------------------------

#[cfg(feature = "selector-parse")]
mod abi_tests {
    use super::*;
    use audit_arena::{stage_ensure, STYLE_SLOT};
    use audit_style_kernel::abi;
    use audit_style_kernel::selector_parse::abi_state;
    use audit_style_kernel::{STATUS_INPUT_MISALIGNED, STATUS_OUT_OF_BOUNDS};

    /// Stage `bytes` in the shared `audit-arena` Style slot and return the
    /// real slot pointer (native pointers are 64-bit; the raw `u32` wasm ABI
    /// truncates, so native tests drive `selector_parse_arena` directly, the
    /// same pattern as `tests/arena_input_zero_copy.rs`).
    fn stage(bytes: &[u8]) -> *const u8 {
        let base = stage_ensure(STYLE_SLOT, bytes.len()).expect("stage Style slot");
        if !bytes.is_empty() {
            // SAFETY: `stage_ensure` reserved `bytes.len()` bytes at `base`.
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
            }
        }
        base as *const u8
    }

    #[test]
    fn selector_parse_abi_roundtrip_and_error_state() {
        let input = b"div.card > span";
        let ptr = stage(input);
        let status = abi::selector_parse_arena(ptr, input.len(), DIALECT_STYLE);
        assert_eq!(status, 0);
        assert_eq!(abi::air_style_selector_abi_version(), 1);
        assert_ne!(abi::air_style_selector_program_ptr(), 0);
        assert_eq!(
            abi::air_style_selector_program_len() as usize,
            parse_to_program(input, DIALECT_STYLE).unwrap().len()
        );
        assert_eq!(
            abi_state::program(),
            parse_to_program(input, DIALECT_STYLE).unwrap()
        );
        assert_eq!(abi::air_style_selector_error_code(), 0);
        assert_eq!(abi::air_style_selector_error_position(), NO_POSITION);
        assert_eq!(abi::air_style_selector_error_message_len(), 0);
        assert_eq!(abi::air_style_selector_error_message_ptr(), 0);

        // failing parse clears the stored program fail-closed
        let bad = b":unknown";
        let bptr = stage(bad);
        let status = abi::selector_parse_arena(bptr, bad.len(), DIALECT_STYLE);
        assert_eq!(status, ERR_UNSUPPORTED_PSEUDO);
        assert_eq!(abi::air_style_selector_program_ptr(), 0);
        assert_eq!(abi::air_style_selector_program_len(), 0);
        assert_eq!(abi::air_style_selector_error_code(), ERR_UNSUPPORTED_PSEUDO);
        assert_eq!(abi::air_style_selector_error_position(), 8);
        assert_eq!(
            u(&abi_state::error_message()),
            "Unsupported pseudo-class ':unknown'"
        );
        assert_eq!(
            abi::air_style_selector_error_message_len() as usize,
            abi_state::error_message().len() * 2
        );
        assert_ne!(abi::air_style_selector_error_message_ptr(), 0);

        // query dialect success clears the error slot again
        let q = b"div > span";
        let qptr = stage(q);
        assert_eq!(
            abi::selector_parse_arena(qptr, q.len(), DIALECT_QUERY),
            0
        );
        assert_eq!(abi::air_style_selector_error_code(), 0);
        assert_eq!(abi::air_style_selector_error_position(), NO_POSITION);
        assert_eq!(abi::air_style_selector_error_message_len(), 0);
        let program = abi_state::program();
        assert_eq!(&program[..4], &CSP1_MAGIC);
        assert_eq!(
            u32::from_le_bytes([program[8], program[9], program[10], program[11]]),
            DIALECT_QUERY
        );
    }

    #[test]
    fn selector_parse_abi_pointer_and_input_validation() {
        // out-of-window pointer -> status 11, program cleared, error recorded
        let input = b"div";
        let ptr = stage(input);
        assert_eq!(abi::selector_parse_arena(ptr, input.len(), DIALECT_STYLE), 0);
        assert_ne!(abi::air_style_selector_program_len(), 0);
        let status = abi::selector_parse_arena(1 as *const u8, 4, DIALECT_STYLE);
        assert_eq!(status, STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_selector_program_len(), 0);
        assert_eq!(abi::air_style_selector_error_code(), STATUS_OUT_OF_BOUNDS);
        assert_eq!(abi::air_style_selector_error_position(), NO_POSITION);
        assert_eq!(abi::air_style_selector_error_message_len(), 0);

        // misaligned in-window pointer -> status 12
        let padded = b"div     ";
        let base = stage(padded);
        let misaligned = unsafe { base.add(1) };
        let status = abi::selector_parse_arena(misaligned, padded.len() - 1, DIALECT_STYLE);
        assert_eq!(status, STATUS_INPUT_MISALIGNED);
        assert_eq!(abi::air_style_selector_error_code(), STATUS_INPUT_MISALIGNED);

        // len == 0 is accepted at any pointer and parses as an empty selector
        assert_eq!(
            abi::selector_parse_arena(std::ptr::null(), 0, DIALECT_STYLE),
            ERR_EMPTY
        );
        assert_eq!(abi::air_style_selector_error_code(), ERR_EMPTY);
        assert_eq!(abi::air_style_selector_error_position(), 0);
        assert_eq!(u(&abi_state::error_message()), "Empty selector list");

        // unknown dialect -> status 9
        let ptr = stage(b"div");
        assert_eq!(abi::selector_parse_arena(ptr, 3, 7), 9);
        assert_eq!(u(&abi_state::error_message()), "unknown selector dialect");

        // invalid UTF-8 -> status 9
        let invalid = [0xffu8, 0xfe];
        let ptr = stage(&invalid);
        assert_eq!(abi::selector_parse_arena(ptr, invalid.len(), DIALECT_STYLE), 9);
        assert_eq!(
            u(&abi_state::error_message()),
            "selector input is not valid UTF-8"
        );
    }

    #[test]
    fn selector_parse_state_is_thread_local() {
        let input = b"div";
        let ptr = stage(input);
        assert_eq!(abi::selector_parse_arena(ptr, input.len(), DIALECT_STYLE), 0);
        assert_ne!(abi::air_style_selector_program_len(), 0);
        let handle = std::thread::spawn(|| {
            (
                abi::air_style_selector_program_len(),
                abi::air_style_selector_error_code(),
                abi::air_style_selector_error_position(),
            )
        });
        let (len, code, pos) = handle.join().unwrap();
        assert_eq!(len, 0);
        assert_eq!(code, 0);
        assert_eq!(pos, NO_POSITION);
    }
}
