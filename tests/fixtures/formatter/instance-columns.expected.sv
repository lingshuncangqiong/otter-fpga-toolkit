module instance_columns;
IBUFDS clock_input (
    .O                              (w_sys_clk                      ),
    .I                              (i_sys_clk_p                    ),
    .IB                             (i_sys_clk_n                    )
);

// 相邻例化沿用相同列。
BUFG clock_buffer (
    .O                              (w_sys_clk_bufg                 ),
    .I                              (w_sys_clk                      )
);

frame_path #(
    .P_MAX_WIDTH                    (P_CAM_WIDTH                    ),// 容量
    .P_BASE_ADDR                    (32'h0000_0000                  ) // 基址
) frame_path_U0 (
    .i_cfg_frame_write_offset_bytes (32'd0                          ),
    .i_frame_count                  (w_mon_frame_count              ),
    .i_cfg_frame_line_bytes         ({15'd0, w_vio_cam_width, 1'b0} ),// 行长度
    .i_cfg_frame_width              (w_vio_cam_width[P_CAM_WIDTH_DW-1:0] ),
    .i_client_operation_valid       ({w_client_1_operation_valid,w_client_0_operation_valid} ),// 长连接
    .o_frame_valid                  (                               ),
    .o_error                        (w_frame_error                  ) // 最后一个端口
);
endmodule
