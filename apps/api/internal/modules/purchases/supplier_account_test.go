package purchases

import (
	"slices"
	"testing"
)

func TestAllocateOldestFirst(t *testing.T) {
	// Discount 50, no credit, two checks: the discount lands on the oldest debt.
	parts, leftover := allocate([]int64{400, 350, 250}, []int64{50, 0, 600, 350})
	want := []allocation{{0, 0, 50}, {2, 0, 350}, {2, 1, 250}, {3, 1, 100}, {3, 2, 250}}
	if leftover != 0 || !slices.Equal(parts, want) {
		t.Fatalf("reparto inesperado: %v, resto %d", parts, leftover)
	}
	if parts, leftover = allocate([]int64{100}, []int64{0, 0, 70, 50, 30}); leftover != 50 ||
		!slices.Equal(parts, []allocation{{2, 0, 70}, {3, 0, 30}}) {
		t.Fatalf("lo que excede la deuda debe quedar como resto: %v, resto %d", parts, leftover)
	}
	if parts, leftover = allocate(nil, []int64{0, 0, 80}); len(parts) != 0 || leftover != 80 {
		t.Fatalf("sin compras todo queda a favor: %v, resto %d", parts, leftover)
	}
}
