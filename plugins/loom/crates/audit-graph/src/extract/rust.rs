//! Rust source extractor for `GraphIr`.

use crate::ir::{GraphIr, Layer, Node, NodeKind, Source};
use std::collections::BTreeSet;
use syn::visit::{self, Visit};

#[derive(Default)]
struct Numbers(BTreeSet<String>);

impl<'a> Visit<'a> for Numbers {
    // Also index the value of a simple literal sum/difference, without
    // evaluating code or assuming a machine integer width.
    fn visit_expr_binary(&mut self, expr: &'a syn::ExprBinary) {
        let number = |e: &syn::Expr| match e {
            syn::Expr::Lit(lit) => match &lit.lit {
                syn::Lit::Int(n) => n.base10_parse::<u128>().ok(),
                _ => None,
            },
            _ => None,
        };
        if let (Some(a), Some(b)) = (number(&expr.left), number(&expr.right)) {
            let value = match expr.op {
                syn::BinOp::Add(_) => a.checked_add(b),
                syn::BinOp::Sub(_) => a.checked_sub(b),
                _ => None,
            };
            if let Some(v) = value {
                self.0.insert(v.to_string());
            }
        }
        visit::visit_expr_binary(self, expr);
    }

    fn visit_lit_int(&mut self, n: &'a syn::LitInt) {
        self.0.insert(n.base10_digits().into());
    }

    // Nested items have their own definitions.
    fn visit_item(&mut self, _: &'a syn::Item) {}
}

struct Functions<'a> {
    file: usize,
    ir: &'a mut GraphIr,
}

impl Functions<'_> {
    fn record(&mut self, sig: &syn::Signature, block: &syn::Block) {
        let index = self.ir.push_node(Node {
            file: self.file,
            start: sig.fn_token.span.start().line,
            end: block.brace_token.span.close().end().line,
            name: sig.ident.to_string(),
            kind: NodeKind::Symbol,
            layer: Layer::Impl,
            version_key: None,
            body: None,
        });
        let mut numbers = Numbers::default();
        numbers.visit_block(block);
        for n in numbers.0 {
            self.ir
                .features
                .code_integers
                .entry(n)
                .or_default()
                .push(index);
        }
    }
}

impl<'a> Visit<'a> for Functions<'_> {
    fn visit_item_fn(&mut self, f: &'a syn::ItemFn) {
        self.record(&f.sig, &f.block);
        visit::visit_item_fn(self, f);
    }

    fn visit_impl_item_fn(&mut self, f: &'a syn::ImplItemFn) {
        self.record(&f.sig, &f.block);
        visit::visit_impl_item_fn(self, f);
    }
}

/// Extract Rust functions and their integer literal features into `ir`.
pub fn extract(file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
    let ast = syn::parse_file(&source.text).map_err(|e| e.to_string())?;
    Functions { file, ir }.visit_file(&ast);
    Ok(())
}
