module parameter_table #(
    parameter integer   P_PPC           =   1                                                                        ,// 像素并行度 (Pixels Per Clock)
    parameter integer   P_VI_DW         =   8                                                                        ,// 输入/输出像素位宽 (8/10/12)
    parameter integer   P_TAG_DW        =   1                                                                        ,// 用户标签位宽
    parameter           P_CHROMA_FILE   =   (P_VI_DW == 12) ?   "modules/isp/isp_colorfulness/data/chroma_u12.hex" :
                                            ((P_VI_DW == 10)?   "modules/isp/isp_colorfulness/data/chroma_u10.hex" :
                                                                "modules/isp/isp_colorfulness/data/chroma_u8.hex"  ) ,// 色度 guard 查找表文件
    parameter           P_LUMA_FILE     =   (P_VI_DW == 12) ?   "modules/isp/isp_colorfulness/data/luma_u12.hex"   :
                                            ((P_VI_DW == 10)?   "modules/isp/isp_colorfulness/data/luma_u10.hex"   :
                                                                "modules/isp/isp_colorfulness/data/luma_u8.hex"    ) ,// 亮度 guard 查找表文件
    localparam integer  P_Y_DW          =   P_VI_DW + 17                                                             ,// 全精度亮度分子位宽
    localparam integer  P_CONTEXT_DW    =   P_TAG_DW + 2 + 3 * P_PPC * P_VI_DW + 21                                   // 伴随流水线上下文打包总位宽
)();
endmodule
