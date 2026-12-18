import Lake
open Lake DSL

package forestRoadMath where
  leanOptions := #[
    ⟨`autoImplicit, false⟩
  ]

@[default_target]
lean_lib ForestRoadMath where
  roots := #[`ForestRoadMath]
