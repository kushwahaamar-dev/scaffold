// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {ScaffoldEscrow} from "../src/ScaffoldEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockToken is ERC20 {
    constructor() ERC20("Mock USDC", "mUSDC") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

contract FeeOnTransferToken is ERC20 {
    uint256 public feeBps;
    constructor(uint256 _feeBps) ERC20("FeeToken", "FEE") { feeBps = _feeBps; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && feeBps > 0) {
            uint256 fee = (value * feeBps) / 10_000;
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @notice Stateful handler driving multiple concurrent jobs in ScaffoldEscrow.
contract EscrowHandler is Test {
    ScaffoldEscrow public esc;
    MockToken public token;
    address public buyer = address(0xB1);
    address public worker = address(0xB2);
    address public arbiter = address(0xB3);

    bytes32[] public jobIds;
    mapping(bytes32 => uint256) public lastWorkerPaid;
    mapping(bytes32 => uint256) public lastBuyerRefunded;
    mapping(bytes32 => bool) public seenFinalized;

    constructor(ScaffoldEscrow _esc, MockToken _token) {
        esc = _esc;
        token = _token;
        uint16[16] memory w;
        w[0] = 2500; w[1] = 2500; w[2] = 2500; w[3] = 2500;

        token.mint(buyer, 1_000_000e6);
        vm.startPrank(buyer);
        token.approve(address(esc), type(uint256).max);
        for (uint256 i = 0; i < 3; i++) {
            uint256 budget = (i + 1) * 100e6 + 7; // non-round budgets to stress rounding
            bytes32 id = esc.initialize(
                i + 1,
                worker,
                arbiter,
                IERC20(address(token)),
                budget,
                uint64(block.timestamp + 1 days),
                uint16(5000 + i * 2000),
                4,
                w,
                keccak256(abi.encodePacked("spec", i))
            );
            esc.deposit(id);
            jobIds.push(id);
        }
        vm.stopPrank();
    }

    function jobCount() external view returns (uint256) { return jobIds.length; }

    function release(uint256 jobIdx, uint8 cpIdx, uint16 scoreBps) external {
        bytes32 id = jobIds[jobIdx % jobIds.length];
        cpIdx = cpIdx % 4;
        scoreBps = uint16(bound(scoreBps, 1, 10_000));
        vm.prank(arbiter);
        try esc.releaseStreamed(id, cpIdx, scoreBps) {} catch {}
        _record(id);
    }

    function pause(uint256 jobIdx, bool p) external {
        bytes32 id = jobIds[jobIdx % jobIds.length];
        vm.prank(arbiter);
        try esc.setPause(id, p) {} catch {}
        _record(id);
    }

    function refund(uint256 jobIdx) external {
        bytes32 id = jobIds[jobIdx % jobIds.length];
        vm.prank(buyer);
        try esc.refundBuyer(id) {} catch {}
        _record(id);
    }

    function finalize(uint256 jobIdx) external {
        bytes32 id = jobIds[jobIdx % jobIds.length];
        try esc.finalizeJob(id) {} catch {}
        _record(id);
    }

    function warpTime(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 2 days));
    }

    function _record(bytes32 id) internal {
        (, , , , , uint256 wp, uint256 br, , , , , , bool fin, ) = esc.getJob(id);
        assertGe(wp, lastWorkerPaid[id], "workerPaid must be monotonic");
        assertGe(br, lastBuyerRefunded[id], "buyerRefunded must be monotonic");
        if (seenFinalized[id]) {
            assertEq(wp, lastWorkerPaid[id], "finalized workerPaid immutable");
            assertEq(br, lastBuyerRefunded[id], "finalized buyerRefunded immutable");
            assertTrue(fin, "finalized irreversible");
        }
        lastWorkerPaid[id] = wp;
        lastBuyerRefunded[id] = br;
        if (fin) seenFinalized[id] = true;
    }
}

contract ScaffoldEscrowInvariantTest is Test {
    ScaffoldEscrow esc;
    MockToken token;
    EscrowHandler handler;

    address buyer = address(0xB1);
    address worker = address(0xB2);
    address arbiter = address(0xB3);

    function setUp() public {
        esc = new ScaffoldEscrow();
        token = new MockToken();
        handler = new EscrowHandler(esc, token);
        targetContract(address(handler));
    }

    /// @notice INV-1 & INV-2 (commit ce0fb09): Contract balance equals exact sum of unspent job budgets.
    function invariant_totalCollateralMatchesEscrowBalance() public view {
        uint256 expectedEscrowBalance = 0;
        uint256 count = handler.jobCount();
        for (uint256 i = 0; i < count; i++) {
            bytes32 id = handler.jobIds(i);
            (, , , , uint256 budget, uint256 wp, uint256 br, , , uint8 cpCount, bool dep, , bool fin, ) = esc.getJob(id);
            assertLe(wp + br, budget, "outflow exceeds budget");
            if (fin) {
                assertEq(wp + br, budget, "finalized job must conserve 100% of budget");
            }
            if (dep) {
                expectedEscrowBalance += (budget - wp - br);
            }
            uint32 progressSum = 0;
            for (uint8 c = 0; c < cpCount; c++) {
                (uint16 w, uint16 rel) = esc.getCheckpointProgress(id, c);
                assertLe(rel, w, "released exceeds checkpoint weight");
                progressSum += rel;
            }
            assertLe(progressSum, 10_000, "total progress exceeds 10000 bps");
        }
        assertEq(token.balanceOf(address(esc)), expectedEscrowBalance, "escrow balance drift");
    }

    // ─── Bug-history property / fuzz tests ────────────────────────────────

    /// @notice Bug ce0fb09: Path-independent rounding for arbitrary budget & 2-step vs 1-step progress.
    function testFuzz_PathIndependentRounding(uint64 budgetRaw, uint16 step1Raw, uint16 step2Raw) public {
        uint256 budget = bound(uint256(budgetRaw), 1, 1e15);
        uint16[16] memory w;
        w[0] = 4000; w[1] = 6000;
        uint16 s1 = uint16(bound(step1Raw, 1, 3999));
        uint16 s2 = uint16(bound(step2Raw, s1 + 1, 4000));

        ScaffoldEscrow e = new ScaffoldEscrow();
        MockToken t = new MockToken();
        t.mint(buyer, budget * 2);
        vm.startPrank(buyer);
        t.approve(address(e), type(uint256).max);
        bytes32 j1 = e.initialize(1, worker, arbiter, IERC20(address(t)), budget, uint64(block.timestamp + 1 days), 8000, 2, w, bytes32(uint256(1)));
        e.deposit(j1);
        bytes32 j2 = e.initialize(2, worker, arbiter, IERC20(address(t)), budget, uint64(block.timestamp + 1 days), 8000, 2, w, bytes32(uint256(1)));
        e.deposit(j2);
        vm.stopPrank();

        vm.startPrank(arbiter);
        e.releaseStreamed(j1, 0, s2);
        e.releaseStreamed(j2, 0, s1);
        e.releaseStreamed(j2, 0, s2);
        vm.stopPrank();

        (, , , , , uint256 wp1, , , , , , , , ) = e.getJob(j1);
        (, , , , , uint256 wp2, , , , , , , , ) = e.getJob(j2);
        assertEq(wp1, wp2, "incremental streaming must match single-step payout");
        assertEq(wp1, (budget * s2) / 10_000);
    }

    /// @notice Bug ce0fb09: Fee-on-transfer tokens are rejected on deposit with BadToken.
    function testFuzz_RejectsFeeOnTransferToken(uint16 feeBpsRaw, uint64 budgetRaw) public {
        uint256 feeBps = bound(uint256(feeBpsRaw), 1, 5000);
        uint256 budget = bound(uint256(budgetRaw), 10_000, 1e12);
        uint16[16] memory w;
        w[0] = 10_000;

        ScaffoldEscrow e = new ScaffoldEscrow();
        FeeOnTransferToken ft = new FeeOnTransferToken(feeBps);
        ft.mint(buyer, budget);
        vm.startPrank(buyer);
        ft.approve(address(e), budget);
        bytes32 id = e.initialize(1, worker, arbiter, IERC20(address(ft)), budget, uint64(block.timestamp + 1 days), 8000, 1, w, bytes32(uint256(1)));
        vm.expectRevert(ScaffoldEscrow.BadToken.selector);
        e.deposit(id);
        vm.stopPrank();
    }

    /// @notice Bug 0463ef1: Tiny budgets where incremental progress rounds to 0 transfer still advance cleanly.
    function testFuzz_ZeroAmountTransferProgress(uint16 budgetRaw, uint16 scoreRaw) public {
        uint256 budget = bound(uint256(budgetRaw), 1, 9_999);
        uint16 score = uint16(bound(scoreRaw, 1, 9_999));
        uint16[16] memory w;
        w[0] = 10_000;

        ScaffoldEscrow e = new ScaffoldEscrow();
        MockToken t = new MockToken();
        t.mint(buyer, budget);
        vm.startPrank(buyer);
        t.approve(address(e), budget);
        bytes32 id = e.initialize(1, worker, arbiter, IERC20(address(t)), budget, uint64(block.timestamp + 1 days), 8000, 1, w, bytes32(uint256(1)));
        e.deposit(id);
        vm.stopPrank();

        vm.prank(arbiter);
        e.releaseStreamed(id, 0, score);
        (, uint16 releasedBps) = e.getCheckpointProgress(id, 0);
        assertEq(releasedBps, score);
        (, , , , , uint256 wp, , , , , , , , ) = e.getJob(id);
        assertEq(wp, (budget * score) / 10_000);
    }

    /// @notice Z3 INV-8 counterexample fix: Budgets exceeding uint256.max / 10_000 revert with BudgetTooLarge.
    function testFuzz_RejectsOverflowingBudget(uint256 extra) public {
        uint256 maxSafe = type(uint256).max / 10_000;
        uint256 tooBig = maxSafe + 1 + (extra % (type(uint256).max - maxSafe));
        uint16[16] memory w;
        w[0] = 10_000;

        ScaffoldEscrow e = new ScaffoldEscrow();
        vm.prank(buyer);
        vm.expectRevert(ScaffoldEscrow.BudgetTooLarge.selector);
        e.initialize(1, worker, arbiter, IERC20(address(token)), tooBig, uint64(block.timestamp + 1 days), 8000, 1, w, bytes32(uint256(1)));
    }
}
