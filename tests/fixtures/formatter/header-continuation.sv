module parameter_depths #(
    parameter integer P_WR_DW = 76, // 数据位宽
    parameter integer P_MIN_DEPTH = 1024, // 最小深度
    parameter bit P_COMPACT = 0, // 紧凑模式
    localparam integer P_STORAGE_DEPTH = P_COMPACT ?
         4 * ((P_MIN_DEPTH + 3) / 4) :
             (1 << $clog2(P_MIN_DEPTH))      , // 物理深度
    localparam integer P_BANK_BITS = $clog2(P_STORAGE_DEPTH + 1), // 段位宽
    localparam integer P_COUNT_DW = $clog2(P_STORAGE_DEPTH + 2 * P_BANK_BITS + 1) // 计数位宽
) ();
endmodule
