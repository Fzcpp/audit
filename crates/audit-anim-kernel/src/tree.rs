//! AnimNodeRow decoder (M199 §6), stride 8 u32:
//!   0 parent i32 (-1 root), 1 child_start u32, 2 child_count u32,
//!   3 node_id i32, 4 style_row u32, 5 pseudo u32 (0 none, 1 before, 2 after),
//!   6 flags u32 (reserved 0), 7 reserved u32 (0).

use crate::STATUS_INVALID_TREE;

pub const ANIM_NODE_STRIDE_U32: usize = 8;
pub const ANIM_NODE_MAX_ROWS: usize = 1_048_576;
pub const PSEUDO_NONE: u32 = 0;
pub const PSEUDO_BEFORE: u32 = 1;
pub const PSEUDO_AFTER: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnimNode {
    pub parent: i32,
    pub child_start: u32,
    pub child_count: u32,
    pub node_id: i32,
    pub style_row: u32,
    pub pseudo: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeError {
    pub code: &'static str,
}

impl TreeError {
    fn new(code: &'static str) -> Self {
        Self { code }
    }
}

impl core::fmt::Display for TreeError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "AnimNodeRow decode error: {}", self.code)
    }
}

impl std::error::Error for TreeError {}

/// Decode + validate an AnimNodeRow table. `style_row_count` is the number of
/// 128-word style rows available.
pub fn decode_nodes(words: &[u32], style_row_count: usize) -> Result<Vec<AnimNode>, TreeError> {
    if words.len() % ANIM_NODE_STRIDE_U32 != 0 {
        return Err(TreeError::new("UnalignedLength"));
    }
    let count = words.len() / ANIM_NODE_STRIDE_U32;
    if count > ANIM_NODE_MAX_ROWS {
        return Err(TreeError::new("RowCountLimit"));
    }
    let mut nodes: Vec<AnimNode> = Vec::with_capacity(count);
    for i in 0..count {
        let base = i * ANIM_NODE_STRIDE_U32;
        let parent = words[base] as i32;
        let child_start = words[base + 1];
        let child_count = words[base + 2];
        let node_id = words[base + 3] as i32;
        let style_row = words[base + 4];
        let pseudo = words[base + 5];
        let flags = words[base + 6];
        let reserved = words[base + 7];
        if flags != 0 || reserved != 0 {
            return Err(TreeError::new("ReservedWordNonZero"));
        }
        if pseudo > PSEUDO_AFTER {
            return Err(TreeError::new("InvalidPseudo"));
        }
        if parent != -1 {
            if parent < 0 || (parent as usize) >= count || parent as usize == i {
                return Err(TreeError::new("InvalidParent"));
            }
        }
        let child_start = child_start as usize;
        let child_end = child_start
            .checked_add(child_count as usize)
            .ok_or_else(|| TreeError::new("ChildRangeOverflow"))?;
        if child_end > count {
            return Err(TreeError::new("ChildRange"));
        }
        if style_row as usize >= style_row_count {
            return Err(TreeError::new("StyleRowOutOfRange"));
        }
        nodes.push(AnimNode {
            parent,
            child_start: child_start as u32,
            child_count,
            node_id,
            style_row,
            pseudo,
        });
    }
    // Acyclic forest check: every parent chain must terminate at a root.
    let mut color = vec![0u8; count]; // 0 unvisited, 1 visiting, 2 done
    for start in 0..count {
        if color[start] == 2 {
            continue;
        }
        let mut path: Vec<usize> = Vec::new();
        let mut cur = start;
        loop {
            if color[cur] == 2 {
                break;
            }
            if color[cur] == 1 {
                return Err(TreeError::new("ParentCycle"));
            }
            color[cur] = 1;
            path.push(cur);
            let parent = nodes[cur].parent;
            if parent == -1 {
                break;
            }
            cur = parent as usize;
        }
        for node in path {
            color[node] = 2;
        }
    }
    Ok(nodes)
}

pub fn status_of(_error: &TreeError) -> u32 {
    STATUS_INVALID_TREE
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(parent: i32, cs: u32, cc: u32, node: i32, style: u32, pseudo: u32, flags: u32, res: u32) -> [u32; 8] {
        [parent as u32, cs, cc, node as u32, style, pseudo, flags, res]
    }

    #[test]
    fn accepts_valid_forest() {
        let mut w = Vec::new();
        w.extend_from_slice(&row(-1, 1, 1, 10, 0, 0, 0, 0));
        w.extend_from_slice(&row(0, 0, 0, 11, 1, PSEUDO_BEFORE, 0, 0));
        let nodes = decode_nodes(&w, 2).unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[1].parent, 0);
        assert_eq!(nodes[1].pseudo, PSEUDO_BEFORE);
    }

    #[test]
    fn rejects_negative_cases() {
        let mut w = Vec::new();
        w.extend_from_slice(&row(-1, 0, 0, 1, 0, 0, 1, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "ReservedWordNonZero");
        let mut w = Vec::new();
        w.extend_from_slice(&row(-1, 0, 0, 1, 0, 3, 0, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "InvalidPseudo");
        let mut w = Vec::new();
        w.extend_from_slice(&row(0, 0, 0, 1, 0, 0, 0, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "InvalidParent");
        let mut w = Vec::new();
        w.extend_from_slice(&row(-1, 0, 0, 1, 5, 0, 0, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "StyleRowOutOfRange");
        let mut w = Vec::new();
        w.extend_from_slice(&row(-1, 1, 2, 1, 0, 0, 0, 0));
        w.extend_from_slice(&row(0, 0, 0, 2, 0, 0, 0, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "ChildRange");
        // 2-node cycle: 0 -> 1 -> 0
        let mut w = Vec::new();
        w.extend_from_slice(&row(1, 0, 0, 1, 0, 0, 0, 0));
        w.extend_from_slice(&row(0, 0, 0, 2, 0, 0, 0, 0));
        assert_eq!(decode_nodes(&w, 1).unwrap_err().code, "ParentCycle");
        // unaligned length
        assert_eq!(decode_nodes(&[0u32; 7], 1).unwrap_err().code, "UnalignedLength");
    }
}
